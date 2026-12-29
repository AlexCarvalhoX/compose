import { downloadMediaViaEvolutionAPI } from '../_shared/whatsapp/evolutionMedia.ts'
import { outboundQuote, sendTextWithQuoteFallback, type OutboundQuote } from '../_shared/whatsapp/outboundQuote.ts'
import { isLidJid, resolveLidPhone, holdLidMessage } from '../_shared/whatsapp/lidIdentity.ts'
import { BURST_FIRST_NOTICE, loadHeldBurstTurns, computeBurstFacts, renderBurstSummary, markBurstSummarized, burstFailedOnlyNotice } from '../_shared/whatsapp/burstSummary.ts'
import { buildInvoiceChoiceQuestion, closeInvoiceChoiceBurst, slotLineCount } from './pipeline/invoiceChoice.ts'
import { planName, PLAN_CATALOG as SHARED_PLAN_CATALOG } from '../_shared/planCatalog.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'
// build:2026-07-15T21:00:00Z-v26-transfer-ambiguous-lean — Fase C portada pro prompt Lean Max (transferência ambígua com template didático), guard V3 anti edit_last_* sem last_entry ativo (kill switch AXIA_V3_EDIT_LAST_ENTRY_GUARD), gate anti-flip com pending_clarification ativo, detector expandido de degeneracy (N tool_calls idênticos + MAX_TOKENS).
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'
import { extractBearer, safeEqual } from '../_shared/safeEqual.ts'
import { flagEnabled, flagNumber } from '../_shared/flags/registry.ts'
import { INTENT_CONTRACT_VERSION } from '../_shared/whatsapp/intentContract.ts'
import { HONEST_FAILURE_NOTICE, isNonDedupableNotice, turnOutcomeFromReply } from '../_shared/whatsapp/failureNotice.ts'
import { acquireReplyLock, releaseReplyLock } from '../_shared/whatsapp/aiFailureCoordinator.ts'
import { deliverSeparateNoticesInOrder } from '../_shared/whatsapp/separateNotice.ts'
import { resolveCategoryAlias } from '../_shared/whatsapp/categoryAliasResolver.ts'
import { sanitizeFieldValue } from '../_shared/whatsapp/fieldValueSanitize.ts'
// Módulos locais: SEMPRE import estático. Import dinâmico de arquivo do
// próprio projeto não é aresta confiável no empacotamento da edge function —
// em 12/08/2026 o `unified-pipeline.ts` não subiu no pacote e todo turno de
// texto morreu com `Module not found` (guard: no-dynamic-local-imports.test.ts).
import { runUnifiedPipeline } from './unified-pipeline.ts'
import { resolveBlockedAccessReply } from './pipeline/blockedAccessReply.ts'
import { handleBench } from './bench.ts'
import { sanitizeOutgoing } from './pipeline/render.ts'
import { resolveEditedTarget, renderEncryptedEditReply } from './pipeline/editedTarget.ts'
import { recordTurnMemory } from './pipeline/turnMemory.ts'
import { getFlag } from './feature-flag.ts'
import { AUDIO_PLACEHOLDER_TEXT, IMAGE_PLACEHOLDER_TEXT } from './pipeline/stages/media-ingest.ts'

// ────────────────────────────────────────────────────────────────────────────
// BOOT LOG OBRIGATÓRIO (Fix 12)
// Sempre que um worker do Edge Functions inicia, registra qual versão do
// contrato está em memória. Sem isso, "esse deploy chegou?" vira tarde de
// debugging — agora resolve em uma busca por "[boot] process-whatsapp" no log.
// ────────────────────────────────────────────────────────────────────────────
import { BUILD_TAG } from './buildTag.ts'

console.log(JSON.stringify({
  event: 'boot',
  function: 'process-whatsapp',
  contract_version: INTENT_CONTRACT_VERSION,
  build_tag: BUILD_TAG,
  booted_at: new Date().toISOString(),
}))
import { todayBRT, toDateStringBRT, currentMonthBRT } from '../_shared/dateUtils.ts'
import { planMonthlyPrice } from '../_shared/pricing.ts'
import { formatCategoriesPromptBlock, getOrgCategories, type OrgCategoriesPayload } from '../_shared/categories.ts'
import { preflight as aiPreflight, recordSuccess as aiRecordSuccess, recordFailure as aiRecordFailure } from '../_shared/ai-guard.ts'
import { AI_CHAT_COMPLETIONS_URL, buildAiHeaders, getAiApiKey, prepareAiChatBody } from '../_shared/aiProvider.ts'
import { maybeAlertAiCreditThreshold } from '../_shared/ai-billing.ts'
import {
  getRandomError,
  blockedBatchMessage,
  planLimitExhaustedMessage,
  conversationalActionsHint,
  quickActionsHint,
  formatRegistrationConfirmation,
  buildRegistrationReply,
  formatBatchConfirmation,
  formatPendingBatchReviewMessage,
  formatAutoConfirmedBatchMessage,
  formatBRL,
  formatImageContextResolutionMessage,
  type RegistrationPayload,
} from '../_shared/messages.ts'
import { renderRegistrationReceipt } from '../_shared/whatsapp/registrationReceipt.ts'
import { handleNumericCommand, readState, recordLastEntry, recordLastMenu, recordRecentBatchContext, writeState, clearState, getPendingBatchMetadata, type LastMenuOption } from '../_shared/whatsappInterceptor.ts'
import { learnTypeCorrection as learnTypeCorrectionShared } from '../_shared/learnClassificationRule.ts'
import { normalizeSubcategoria } from '../_shared/correctionHistory.ts'
import { buildPostRegistrationAlerts } from '../_shared/postRegistrationAlerts.ts'
import { resolveCardDueDate, calcBillingMonth as sharedCalcBillingMonth } from '../_shared/cardDueDate.ts'
import {
  renderFirstContact as v2RenderFirstContact,
  renderReturning as v2RenderReturning,
  renderFallback as v2RenderFallback,
  renderFirstContactNoAuth as v2RenderFirstContactNoAuth,
  renderLeadNudge as v2RenderLeadNudge,
  renderLeadFarewell as v2RenderLeadFarewell,
  renderLeadHowToLink as v2RenderLeadHowToLink,
  renderLeadAlreadyRegistered as v2RenderLeadAlreadyRegistered,

  renderAccessBlock as v2RenderAccessBlock,
  renderUsageLimitReached as v2RenderUsageLimitReached,
  renderUsagePreWarning as v2RenderUsagePreWarning,
  renderMilestoneReached as v2RenderMilestoneReached,
  renderValidationError,
  renderImageProcessingFallback,
  renderBatchAutoRegistered,
  spaceReceiptLabel,
  URLS as AXIA_URLS,
  type LeadIntent,
} from './pipeline/render.ts'
import { buildBatchDraft, type BatchDraft, type BatchDraftItem } from './contracts/batch-draft.ts'
import { parseBatchMultimodal } from './pipeline/batch-multimodal-parser.ts'
import { assessBatchReviewNeed, shouldPromoteBatchDraft } from './pipeline/batch-routing.ts'
import { coerceBatchDraft, renderBatchDraftPreview } from './pipeline/batch-review.ts'
import { enrichBatchDraftForPreview, findCardByName } from './pipeline/batch-draft-enrichment.ts'
import { normalizeFinancialText } from '../_shared/whatsapp/semantic-normalizer.ts'
import { buildMediaDedupMenuText, persistMediaDedupMenuState } from '../_shared/whatsapp/mediaDedupNotifier.ts'
import { commitReviewBatchDraft, createWhatsappReviewSession, formatWhatsappReviewLinkMessage } from '../_shared/whatsappReview.ts'
import { normalizeToOrgSlug } from '../_shared/categoryNormalization.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'
import { aiConsentRequestNotice, aiConsentHeldNotice, aiConsentAudioHeldNotice, aiConsentDeclinedNotice, aiConsentDeclinedHeldNotice, aiConsentGrantedNotice, aiConsentDeclinedInChatNotice, aiConsentUnverifiedPhoneNotice, aiConsentUnverifiedReplyNotice, aiConsentReplyRetryNotice, CONSENT_NOTICE_VERSION } from '../_shared/whatsapp/consentNotice.ts'
import { parseConsentReply, markConsentAsked, recentConsentAskVersion, CONSENT_DECLINED_NOTICE_TTL_SECONDS } from '../_shared/whatsapp/consentReply.ts'
import { storeConsentMedia } from '../_shared/whatsapp/consentMedia.ts'
import { isEvolutionHealthy, markEvolutionHealthy } from './resilience/evolution-health.ts'
import { persistPendingDelivery } from './resilience/redeliver.ts'
import { cancelPendingRetries, classifyAiFailure } from '../_shared/whatsapp/retryQueue.ts'
import { runBlockedFreeChat } from './_blockedFreeChat.ts'
import {
  copyWaitInitial,
  copyWait429,
  copyCreditsExhausted,
  RESILIENCE_OUTBOUND_TAG,
  RESILIENCE_DEDUP_WINDOW_MS,
} from '../_shared/whatsapp/copy/resilience.ts'
import { URLS } from './pipeline/render.ts'
import { buildContextEnvelope as buildReplayContextEnvelope } from './pipeline/contextEnvelope.ts'
import { resolveTurn as resolveReplayTurn } from './pipeline/turnResolver.ts'
import { planIsSafeToExecute as replayPlanIsSafe } from './pipeline/turnExecutor.ts'
import { claimNotice } from '../_shared/whatsapp/noticeMemory.ts'
import { FREE_TIER_NOTICE_KEY, FREE_TIER_NOTICE_TTL_SECONDS } from '../_shared/whatsapp/freeTierNotice.ts'
import { accessEndedInvite, accessEndedShort } from '../_shared/whatsapp/accessEndedNotice.ts'
import { orgEverPaid } from '../_shared/orgEverPaid.ts'

/**
 * Garante que toda confirmação de registro termine com hint conversacional.
 * Idempotente — se o menu já estiver presente, não duplica.
 * Também remove o bordão "Se for receita/despesa, me responde..." que duplica
 * a função de [1.3] Inverter tipo do submenu.
 */
function ensureRegisterMenu(reply: string | null | undefined): string {
  if (!reply) return reply || ''
  let out = reply
  out = out.replace(/\s*Se for receita,\s*me responde\s*"é receita"\s*que corrijo\.?/gi, '')
  out = out.replace(/\s*Se for despesa,\s*me responde\s*"é despesa"\s*que corrijo\.?/gi, '')
  out = out.trimEnd()
  if (out.includes('muda a categoria para') || out.includes('cancela esse lançamento')) return out
  const hasCard = /💳|fatura\s+[a-zçãé]+\/\d{2}|fatura\s+[a-zçãé]+\s+de\s+\d{4}/i.test(out)
  return out + '\n\n' + conversationalActionsHint('register', { hasCard }).trimStart()
}

const IMAGE_CONTEXT_KEYWORDS = /configurações|configuracoes|categoria.*criar|criar.*categoria|subcategoria|ainda não foi criada|não existe no seu perfil|nao existe no seu perfil|vá em configurações|va em configuracoes|acesse configurações|acesse configuracoes/i
const IMAGE_FINANCIAL_HINTS = /r\$|\brs\b|pix|crédito|credito|débito|debito|compra|mercado|farmácia|farmacia|uber|ifood|recebi|recebido|sal[aá]rio|fatura|cart[aã]o|nubank|inter|itau|ita[uú]|bradesco|santander|caixa|picpay|mercado pago/i

function looksLikeFinancialImageSignal(text?: string | null): boolean {
  if (!text) return false
  return IMAGE_FINANCIAL_HINTS.test(text)
}

function hasUsefulImageTranscription(text?: string | null): boolean {
  return !!text && text.trim().length >= 12
}

type PendingImageResolutionKind = 'ask_disambiguation' | 'treat_as_new_financial_input' | 'generic_visual_context' | 'post_creation_followup'

async function readPendingImageResolutionContext(supabase: any, phone: string) {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('organization_id, last_entry_id, last_entry_table, last_entry_snapshot, menu_state, menu_payload, updated_at')
    .eq('phone', phone)
    .maybeSingle()
  return data || null
}

function buildPendingImageResolutionReply(opts: {
  kind: PendingImageResolutionKind
  entryDescription?: string | null
  entryAmount?: number | null
  categoryName?: string | null
}) {
  return formatImageContextResolutionMessage({
    kind: opts.kind === 'post_creation_followup'
      ? 'post_creation_followup'
      : opts.kind === 'generic_visual_context'
      ? 'generic_visual_context'
      : 'ambiguous_previous_or_new',
    entryDescription: opts.entryDescription,
    entryAmount: opts.entryAmount,
    categoryName: opts.categoryName,
  })
}

async function persistPendingImageResolution(args: {
  supabase: any
  phone: string
  organizationId: string
  baseState: any | null
  kind: PendingImageResolutionKind
  entryDescription?: string | null
  entryAmount?: number | null
  categoryName?: string | null
}) {
  await writeState(args.supabase, args.phone, args.organizationId, {
    last_entry_id: args.baseState?.last_entry_id ?? null,
    last_entry_table: args.baseState?.last_entry_table ?? null,
    last_entry_snapshot: args.baseState?.last_entry_snapshot ?? null,
    menu_state: 'awaiting_image_context_resolution',
    menu_payload: {
      ...(args.baseState?.menu_payload && typeof args.baseState.menu_payload === 'object' ? args.baseState.menu_payload : {}),
      resolution_kind: args.kind,
      entry_description: args.entryDescription ?? null,
      entry_amount: args.entryAmount ?? null,
      entry_id: args.baseState?.last_entry_id ?? null,
      entry_table: args.baseState?.last_entry_table ?? null,
      category_name: args.categoryName ?? null,
    },
  })
}

function buildMediaContinuityFallback(args: {
  type: 'audio' | 'image'
  reason: 'processing_failed' | 'delivery_failed' | 'stale' | 'empty'
}) {
  if (args.type === 'image') {
    if (args.reason === 'empty') {
      return renderValidationError('image_no_text', {
        hint: 'Se for um print bancário, tente reenviar sem corte e com o valor visível.',
      })
    }
    return renderImageProcessingFallback({ kind: 'processing_failed' })
  }

  if (args.reason === 'empty') {
    return renderValidationError('audio_silent')
  }

  return 'Recebi seu áudio, mas não consegui concluir o processamento agora. 🎙️ Se puder, me manda de novo ou escreve valor + descrição que eu sigo daqui.'
}

/**
 * Em modo LEAN, quando a transcrição cai (timeout/5xx/empty/etc), nunca delegamos
 * pro V2 multimodal (4× mais caro). Devolvemos resposta honesta ao usuário.
 */
function pickHonestLeanMediaReply(
  mediaType: 'audio' | 'image',
  failureKind: string,
): string {
  if (failureKind === 'image_no_financial_data') {
    return '📸 Olhei essa imagem e não vi dados financeiros pra registrar. Se for comprovante, manda um print mais nítido (com valor e descrição visíveis) ou me descreve em texto.'
  }
  if (failureKind === 'empty_transcript') {
    return mediaType === 'audio'
      ? '🎙️ Não consegui entender esse áudio. Pode gravar de novo falando o valor e a descrição, ou me mandar por texto?'
      : '📸 Não consegui ler essa imagem. Pode me descrever em texto o lançamento?'
  }
  if (failureKind === 'unparseable_data_uri') {
    return mediaType === 'audio'
      ? '🎙️ Esse formato de áudio não rolou aqui. Tenta gravar de novo direto pelo WhatsApp.'
      : '📸 Esse formato de imagem não rolou. Tenta enviar como foto (não como documento).'
  }
  if (failureKind === 'timeout' || failureKind === 'http_5xx' || failureKind === 'network_error') {
    return mediaType === 'audio'
      ? '🎙️ Tive um problema técnico pra processar esse áudio agora. Pode mandar de novo daqui a pouco, ou escrever o valor + descrição em texto?'
      : '📸 Tive um problema técnico pra ler essa imagem. Pode mandar de novo, ou me descrever em texto?'
  }
  return mediaType === 'audio'
    ? '🎙️ Não consegui processar esse áudio. Manda por texto: valor e descrição.'
    : '📸 Não consegui processar essa imagem. Manda por texto: valor e descrição.'
}

async function deliverReplyWithFallback(args: {
  instance: string
  phone: string
  primaryReply: string
  fallbackReply?: string | null
  /** I.59 — id da mensagem (ou trace) do turno; a trava vale por telefone + turno. */
  turnKey?: string | null
  quote?: OutboundQuote
  /** Move I.70 — recibos de commit real ou replay forçado nunca sofrem dedup por texto. */
  skipContentDedup?: boolean
}): Promise<{ delivered: boolean; deliveredText: string; usedFallback: boolean; failureReason?: string; skipped?: boolean }> {
  // Fase 3 — Lock por turno (60s) pra impedir 2-3 mensagens no mesmo invoke
  // quando bypass + render error + orphan recovery disparam em cascata.
  // Fail-open: se o lock devolver erro, cai pro envio normal.
  if (!acquireReplyLock(args.phone, args.turnKey)) {
    console.warn('[reply_lock_skipped]', JSON.stringify({
      phone: args.phone,
      preview: (args.primaryReply || '').slice(0, 60),
      reason: 'duplicate_in_turn',
    }))
    // Decisão 24/06/2026 (A.4) — Fix 65 só instrumentou o caminho dedup DENTRO de
    // sendTextMessageDetailed. Esse return antecipado nunca disparava
    // `mark('evolution.send_text.response')`, resultando em
    // `latency_evolution_send_ms = NULL` em turnos de confirmação dedup
    // (ex.: `v3_confirm_batch_cancel_done`). Fechamos o gap aqui.
    try {
      const { mark } = await import('../_shared/observability/mark.ts')
      mark(
        { trace_id: (globalThis as any).__currentTraceId ?? null } as any,
        'evolution.send_text.response',
        {
          latency_ms: 0,
          http_status: 0,
          skipped_reason: 'reply_lock_held',
        },
      )
    } catch (_e) { /* noop */ }
    return {
      delivered: false,
      deliveredText: args.primaryReply,
      usedFallback: false,
      skipped: true,
      failureReason: 'reply_lock_duplicate_in_turn',
    }
  }

  let primaryReason: string | undefined
  try {
    const primary = await sendTextMessageDetailed(
      args.instance,
      args.phone,
      args.primaryReply,
      args.quote,
      args.skipContentDedup ? { skipContentDedup: true } : undefined,
    )
    if (primary.ok) {
      return { delivered: true, deliveredText: args.primaryReply, usedFallback: false }
    }
    primaryReason = primary.reason
  } catch (error) {
    primaryReason = error instanceof Error ? error.message : String(error)
    console.warn('[reply_delivery_primary_failed]', primaryReason)
  }

  if (args.fallbackReply) {
    try {
      const fallback = await sendTextMessageDetailed(args.instance, args.phone, args.fallbackReply, args.quote)
      if (fallback.ok) {
        return { delivered: true, deliveredText: args.fallbackReply, usedFallback: true }
      }
    } catch (error) {
      console.warn('[reply_delivery_fallback_failed]', error instanceof Error ? error.message : error)
    }
  }

  // Falha real de envio: libera a trava para o reenvio não ser barrado.
  releaseReplyLock(args.phone, args.turnKey)
  return { delivered: false, deliveredText: args.primaryReply, usedFallback: false, failureReason: primaryReason }
}

/**
 * Move I.46 — Envia avisos de ação em mensagem própria logo após o recibo
 * principal (ordem garantida) e persiste cada fala em `whatsapp_conversations`
 * para que dedup e `<DIALOGO_RECENTE>` do próximo turno enxerguem o pedido.
 */
async function deliverAndRecordSeparateNotices(args: {
  supabase: any
  instance: string
  phone: string
  organizationId: string | null
  primaryDelivered: boolean
  primaryReply: string
  notices?: string[] | null
  traceId?: string | null
  stage?: string | null
  messageType?: string
}): Promise<Array<{ text: string; delivered: boolean; failureReason?: string }>> {
  const results = await deliverSeparateNoticesInOrder({
    primaryDelivered: args.primaryDelivered,
    primaryReply: args.primaryReply,
    notices: args.notices,
    send: (text) => sendTextMessageDetailed(args.instance, args.phone, text),
  })
  if (!results.length) return results

  const cleanNum = String(args.phone).replace('@s.whatsapp.net', '')
  for (const item of results) {
    let outboundId: string | null = null
    try {
      const hash = await sha256(item.text).catch(() => item.text.slice(0, 200))
      outboundId = _takeOutboundId(`${cleanNum}:${hash}`)
    } catch { /* noop */ }

    const noticeMeta: Record<string, unknown> = {
      action: 'separate_action_notice',
      capability_id: 'whatsapp:separate_action_notice',
      contract_version: INTENT_CONTRACT_VERSION,
      intent_source: 'unified_pipeline',
      pipeline: 'unified',
      trace_id: args.traceId ?? null,
      stage: args.stage ?? null,
      message_type: args.messageType ?? 'text',
      instance: args.instance || null,
      delivered: item.delivered,
      ...(item.delivered ? {} : { delivery_error: item.failureReason ?? 'delivery_failed' }),
    }

    try {
      await args.supabase.from('whatsapp_conversations').insert({
        phone: args.phone,
        organization_id: args.organizationId,
        role: 'assistant',
        content: item.text,
        media_type: 'text',
        metadata: noticeMeta,
        delivered: item.delivered,
        ...(outboundId ? { message_id: outboundId } : {}),
      })
    } catch (e) {
      console.warn('[separate_notice_history_failed]', e instanceof Error ? e.message : String(e))
    }

    if (!item.delivered && item.text && args.phone) {
      persistPendingDelivery(args.supabase, {
        phone: args.phone,
        organization_id: args.organizationId,
        instance: args.instance || null,
        content: item.text,
        media_type: 'text',
        metadata: noticeMeta,
        last_error: item.failureReason || 'delivery_failed',
        source: 'delivery_retry',
      }).catch((e) => console.warn('[separate_notice_retry_persist_failed]', e instanceof Error ? e.message : e))
    }
  }

  console.info('[separate_notices_delivered]', JSON.stringify({
    trace_id: args.traceId ?? null,
    count: results.length,
    delivered_count: results.filter((r) => r.delivered).length,
  }))
  return results
}

async function finalizeBatchReviewHandoff(args: {
  supabase: any
  instance: string
  phone: string
  organizationId: string
  userId: string
  inboundText: string | null
  messageType: 'text' | 'audio' | 'image'
  draft: BatchDraft
  messageId?: string
  traceId?: string
}) {
  console.info(`[media_batch_handoff_${args.draft.review_reason ?? 'unknown'}]`, JSON.stringify({
    trace_id: args.traceId ?? null,
    item_count: args.draft.items.length,
    review_reason: args.draft.review_reason ?? null,
    risk_flags: args.draft.review_risk_flags ?? [],
    source: args.draft.source,
  }))

  // Fix 46.1 — Guard "0 itens nunca vira preview". Se o draft chegou aqui
  // vazio (bug de upstream em applyBatchDraftFieldUpdate, canonical-router,
  // etc.), respondemos amigável em vez do template fantasma "(0 lançamentos)".
  if (!args.draft.items || args.draft.items.length === 0) {
    console.error('[batch_review_handoff_empty_draft]', JSON.stringify({
      trace_id: args.traceId ?? null,
      review_reason: args.draft.review_reason ?? null,
      source: args.draft.source,
      reason: 'empty_draft_blocked_at_handoff',
    }))
    const fallbackReply = 'Não consegui montar essa lista direitinho. Pode me contar de novo o que quer registrar?'
    await deliverReplyWithFallback({
      instance: args.instance,
      phone: args.phone,
      primaryReply: fallbackReply,
      fallbackReply: null,
      turnKey: args.traceId ?? null,
    })
    return new Response(JSON.stringify({
      success: false,
      action: 'batch_review_handoff_empty_draft_blocked',
      reply_message: fallbackReply,
      transaction_id: null,
      trace_id: args.traceId ?? null,
    }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }

  const shouldUseReviewLink = args.draft.items.length > 3 || args.draft.review_reason === 'edit_intent'
  let reply = renderBatchDraftPreview(args.draft)
  let reviewSessionId: string | null = null

  if (shouldUseReviewLink) {
    const review = await createWhatsappReviewSession({
      supabase: args.supabase,
      organizationId: args.organizationId,
      userId: args.userId,
      phone: args.phone,
      source: 'batch_draft',
      draft: args.draft,
    })
    reviewSessionId = review.sessionId
    reply = formatWhatsappReviewLinkMessage({
      url: review.url,
      expiresAt: review.expiresAt,
      itemCount: args.draft.items.length,
      reviewReason: args.draft.review_reason ?? null,
      reused: review.reused,
      preview: formatPendingBatchReviewMessage(
        args.draft.items.map((item) => ({
          description: item.description || 'Lançamento',
          amount: Number(item.amount_total || 0),
          type: item.type,
          category: (item.category_display_name ?? item.category) ? displayCategory(item.category_display_name ?? item.category) : null,
          subcategory: (item.subcategory_display_name ?? item.subcategory) ? displayCategory(item.subcategory_display_name ?? item.subcategory) : null,
          has_card: !!item.card_name,
          card_name: item.card_name ?? null,
          billing_month: item.billing_month ?? null,
          due_date: item.due_date ?? null,
          installment: Number(item.installments || 1) > 1 ? { current: Number(item.installment_current || 1), total: Number(item.installments || 1) } : null,
        })),
        {
          expiresAtText: formatReviewExpiryText(review.expiresAt),
        },
      ),
    })
  }

  const delivery = await deliverReplyWithFallback({
    instance: args.instance,
    phone: args.phone,
    primaryReply: reply,
    fallbackReply: args.messageType === 'text'
      ? null
      : buildMediaContinuityFallback({ type: args.messageType, reason: 'delivery_failed' }),
    turnKey: args.traceId ?? null,
  })

  await saveConversation(
    args.supabase,
    args.phone,
    args.organizationId,
    args.inboundText || `[${args.messageType}]`,
    delivery.deliveredText,
    args.messageType === 'text' ? null : args.messageType,
    {
      action: 'batch_review_handoff',
      draft_id: args.draft.draft_id,
      source: args.draft.source,
      item_count: args.draft.items.length,
      review_session_id: reviewSessionId,
      trace_id: args.traceId ?? null,
      delivery_success: delivery.delivered,
      fallback_sent: delivery.usedFallback,
      delivery_error: delivery.delivered ? null : (delivery.failureReason ?? 'unknown'),
      instance: args.instance,
    },
    args.messageId,
    delivery.delivered,
  )

  return new Response(JSON.stringify({
    ...buildProcessingResponse({
      action: 'batch_review_handoff',
      reply_message: delivery.deliveredText,
      transaction_id: null,
      trace_id: args.traceId ?? null,
      delivery,
    }),
  }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

/**
 * Confidence-first batch auto-register: comita o lote silenciosamente e responde
 * com o render enxuto (renderBatchAutoRegistered) — sem aguardar "pode salvar".
 * Diferença de finalizeBatchReviewHandoff: aqui já registra direto. Usado quando
 * canonical-router decide kind='batch_auto_register' (todos itens com confiança alta).
 */
async function finalizeBatchAutoRegisterHandoff(args: {
  supabase: any
  instance: string
  phone: string
  organizationId: string
  userId: string
  orgType?: string | null
  /** 2+ espaços do usuário — habilita o rótulo "na empresa" no recibo. */
  hasMultipleSpaces?: boolean
  isOrgOwner?: boolean
  inboundText: string | null
  messageType: 'text' | 'audio' | 'image'
  draft: BatchDraft
  messageId?: string
  traceId?: string
}) {
  console.info('[batch_auto_register_handoff]', JSON.stringify({
    trace_id: args.traceId ?? null,
    item_count: args.draft.items.length,
    source: args.draft.source,
  }))

  // Fix 43.11 (Bloco 3.1) — Status intermediário pra batches grandes.
  // Antes do commit (que demora ~5-15s pra 3+ itens), manda 1 ack falando o que
  // entendeu — reduz a sensação de "travou" sem mexer no pipeline. Não bloqueia.
  if (args.draft.items.length >= 3) {
    const itemCount = args.draft.items.length
    const sourceEmoji = args.messageType === 'audio' ? '🎧' : args.messageType === 'image' ? '📸' : '📋'
    const sourceLabel = args.messageType === 'audio' ? 'áudio' : args.messageType === 'image' ? 'imagem' : 'mensagem'
    const ack = `${sourceEmoji} Entendi seu ${sourceLabel}: identifiquei *${itemCount} lançamentos*. Já tô registrando…`
    sendOnceOutbound({
      instance: args.instance,
      phone: args.phone,
      text: ack,
      kind: 'batch_ack',
      messageId: args.messageId ?? null,
    }).catch((e) => {
      console.warn('[batch_auto_register_ack_failed]', (e as Error).message)
    })
  }

  const committed = await commitReviewBatchDraft({
    supabase: args.supabase,
    draft: args.draft,
    orgId: args.organizationId,
    userId: args.userId,
    orgType: args.orgType ?? null,
    isOrgOwner: args.isOrgOwner ?? false,
    phone: args.phone,
    rawMessage: args.inboundText,
  })

  // Falha de commit → cai pro fluxo de review como fallback seguro
  if (!committed.ok) {
    console.warn('[batch_auto_register_commit_failed]', JSON.stringify({
      trace_id: args.traceId ?? null,
      error: committed.error ?? null,
    }))
    return await finalizeBatchReviewHandoff({
      supabase: args.supabase,
      instance: args.instance,
      phone: args.phone,
      organizationId: args.organizationId,
      userId: args.userId,
      inboundText: args.inboundText,
      messageType: args.messageType,
      draft: args.draft,
      messageId: args.messageId,
      traceId: args.traceId,
    })
  }

  // Render rico confidence-first usando TODOS os campos do draft (categoria,
  // subcategoria, fatura, parcela atual, assumptions). Mantém paridade visual
  // com o registro single — sem regressão pro one-liner enxuto antigo.
  const reply = renderBatchAutoRegistered({
    spaceLabel: spaceReceiptLabel(args.orgType, args.hasMultipleSpaces),
    items: args.draft.items.map((item) => ({
      type: item.type,
      amount_total: Number(item.amount_total || 0),
      amount_per_installment: item.amount_per_installment ?? null,
      installments: Number(item.installments || 1),
      installment_current: item.installment_current ?? 1,
      card_name: item.card_name ?? null,
      billing_month: item.billing_month ?? null,
      description: item.description ?? null,
      observation: (item as any).observation ?? null,
      due_date: item.due_date ?? null,
      purchase_date: item.purchase_date ?? null,
      category: item.category ?? null,
      subcategory: item.subcategory ?? null,
      category_display_name: item.category_display_name ?? null,
      subcategory_display_name: item.subcategory_display_name ?? null,
      assumptions: item.assumptions ?? null,
    })),
  })

  // Persiste lastEntry pra "muda o do Inter" / "cancela o 2" funcionarem em NLP
  if (committed.lastEntry) {
    try {
      await recordLastEntry(args.supabase, args.phone, args.organizationId, committed.lastEntry)
      const hasAnyCard = (committed.batchItems || []).some((item: any) => !!item.has_card)
      const batchMenuOptions: LastMenuOption[] = [
        { n: 1, action: 'batch_edit', label: 'Editar item' },
        { n: 2, action: 'batch_cancel', label: 'Cancelar item' },
        { n: 3, action: 'batch_change_category', label: 'Mudar categoria' },
        { n: 4, action: 'batch_change_subcategory', label: 'Mudar subcategoria' },
      ]
      if (hasAnyCard) batchMenuOptions.push({ n: 5, action: 'batch_move_invoice', label: 'Mover pra outra fatura' })

      // Persiste o batch_draft completo no menu_payload pra que o pre-router de
      // edit-intent (pipeline-v2.ts) saiba quantos itens existem e dispare a rota
      // correta — Magic Link complex_edit pra ≥3 itens, micropergunta NLP pra 1-2.
      // Anexa persisted_id em cada item pra edição rastreável por id.
      const batchItems = committed.batchItems || []
      const batchDraftWithIds = {
        ...args.draft,
        items: args.draft.items.map((it, idx) => ({
          ...it,
          persisted_id: (batchItems[idx] as any)?.id ?? null,
          persisted_table: (batchItems[idx] as any)?.table ?? null,
        })),
      }
      // IMPORTANTE: `source: 'batch_recorded'` (não 'batch_auto_registered').
      // O `pipeline-v2.ts` aceita apenas `batch_item_picker_cancel` e `batch_recorded`
      // como âncoras pro fast-path `menu_numeric_multi` ("cancela 7,4,3 e 10"). Os
      // outros dois callsites de batch (index.ts:1500 e :12119) já usavam o nome
      // correto — só o auto-register handoff estava com o rótulo legado, fazendo
      // o pipeline rejeitar a regra determinística e cair no batch-ai-parser.
      await recordLastMenu(args.supabase, args.phone, args.organizationId, {
        source: 'batch_recorded',
        options: batchMenuOptions,
        extra: { batch_draft: batchDraftWithIds },
      })

      // Fix 43 Frente B — janela NLP-first de 10min de "lembrança" do lote.
      // Permite que o Gemini interprete correções em linguagem livre como
      // "o do Nubank é alimentação", "muda a primeira pra moradia" sem sintaxe rígida.
      try {
        const recentItems = args.draft.items.map((it, idx) => {
          const persisted = batchItems[idx] as any
          return {
            idx: idx + 1,
            persisted_id: persisted?.id ?? null,
            persisted_table: persisted?.table ?? null,
            type: it.type as 'expense' | 'income',
            amount: Number(it.amount_total || 0),
            description: it.description ?? null,
            category: it.category ?? null,
            subcategory: it.subcategory ?? null,
            card_name: it.card_name ?? null,
          }
        })
        await recordRecentBatchContext(args.supabase, args.phone, args.organizationId, {
          draft_id: args.draft.draft_id ?? null,
          items: recentItems,
        })
        console.info('[recent_batch_context_recorded]', JSON.stringify({
          trace_id: args.traceId ?? null,
          draft_id: args.draft.draft_id ?? null,
          item_count: recentItems.length,
          ttl_min: 10,
          call_site: 'finalizeBatchAutoRegisterHandoff',
        }))
      } catch (rbcErr) {
        console.warn('⚠️ recordRecentBatchContext failed:', rbcErr instanceof Error ? rbcErr.message : rbcErr)
      }

      // ─── PR-D — Snapshot do turno coordenado ───────────────────────────
      // Quando o lote tem ≥2 itens, persiste um snapshot compacto para
      // que correções pós-resposta ("muda o #2 pra 57", "o do mercado é
      // pessoal") sejam roteadas via edit_coordinated_turn_item. Fire-and
      // -forget — falha nunca derruba o turno.
      try {
        const { isCoordinatedTurnEditEnabled } = await import('../_shared/whatsapp/contextLastTurn.ts')
        const editEnabled = await isCoordinatedTurnEditEnabled().catch(() => false)
        if (editEnabled && args.draft.items.length >= 2) {
          const { persistCoordinatedTurnSnapshot } = await import('../_shared/whatsapp/coordinatedTurnSnapshot.ts')
          const items = args.draft.items.map((it, idx) => {
            const persisted = (committed.batchItems || [])[idx] as any
            const kind: 'expense' | 'income' = (it.type as any) === 'income' ? 'income' : 'expense'
            return {
              idx: idx + 1,
              kind,
              table: (persisted?.table ?? null) as 'contas_pagar' | 'contas_receber' | null,
              entry_id: (persisted?.id ?? null) as string | null,
              label: (it.description ?? null) as string | null,
              amount: Number(it.amount_total || 0),
              categoria: (it.category_display_name ?? it.category ?? null) as string | null,
            }
          })
          await persistCoordinatedTurnSnapshot({
            phone: args.phone,
            organization_id: args.organizationId,
            turn_id: args.traceId ?? args.draft.draft_id ?? `turn_${Date.now()}`,
            items,
          })
        }
      } catch (snapErr) {
        console.warn('[coordinated_turn_persist_threw]', (snapErr as Error)?.message)
      }
    } catch (e) {
      console.warn('⚠️ batch_auto_register recordLastEntry failed:', e instanceof Error ? e.message : e)
    }
  }

  // Fix 17/31 — alertas pós-registro agregados por cartão (limite) e por categoria
  // (orçamento/frequência). Centralizado em `buildBatchAggregatedAlerts` pra
  // garantir paridade com pipeline-v2 e telemetria estruturada (Invariante 3).
  let alertsText = ''
  try {
    const { buildBatchAggregatedAlerts } = await import('../_shared/buildBatchAggregatedAlerts.ts')
    const result = await buildBatchAggregatedAlerts(
      args.supabase,
      (committed.batchItems || []) as any[],
      {
        organizationId: args.organizationId,
        phone: args.phone ?? null,
        today: todayBRT(),
        traceId: args.traceId ?? null,
        callSite: 'finalizeBatchAutoRegisterHandoff',
      },
    )
    alertsText = result.text
  } catch (alertErr) {
    console.warn('[batch_auto_register] alerts aggregate failed:', (alertErr as Error).message)
  }

  const replyWithAlerts = reply + alertsText

  const delivery = await deliverReplyWithFallback({
    instance: args.instance,
    phone: args.phone,
    primaryReply: replyWithAlerts,
    fallbackReply: args.messageType === 'text'
      ? null
      : buildMediaContinuityFallback({ type: args.messageType, reason: 'delivery_failed' }),
    turnKey: args.traceId ?? null,
  })

  await saveConversation(
    args.supabase,
    args.phone,
    args.organizationId,
    args.inboundText || `[${args.messageType}]`,
    delivery.deliveredText,
    args.messageType === 'text' ? null : args.messageType,
    {
      action: 'batch_auto_register_commit',
      draft_id: args.draft.draft_id,
      source: args.draft.source,
      item_count: args.draft.items.length,
      inserted_count: committed.batchItems?.length || 0,
      trace_id: args.traceId ?? null,
      delivery_success: delivery.delivered,
      fallback_sent: delivery.usedFallback,
      delivery_error: delivery.delivered ? null : (delivery.failureReason ?? 'unknown'),
      instance: args.instance,
    },
    args.messageId,
    delivery.delivered,
  )

  return new Response(JSON.stringify({
    ...buildProcessingResponse({
      action: 'batch_auto_register_commit',
      reply_message: delivery.deliveredText,
      transaction_id: committed.lastEntry?.id || null,
      trace_id: args.traceId ?? null,
      delivery,
    }),
  }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

/**
 * Detecta vazamento de sintaxe técnica/interna em texto que iria pro usuário.
 * Cobre: chamadas de tool em formato pseudo-código (default_api.x(), print(), tool_calls,
 * register_income(...), register_expense(...), tags <ctrl..>), JSON de tool nu, e
 * referências internas a "process_message"/"reply_message".
 */
function isLeakedTechnicalText(text: string): boolean {
  if (!text) return false
  const t = text.toLowerCase()
  if (/\bdefault_api\./.test(t)) return true
  if (/\bprint\s*\(/.test(t)) return true
  if (/<ctrl\d+>|<\/?ctrl/i.test(text)) return true
  if (/\bregister_(income|expense|multiple|card_expense)\s*\(/.test(t)) return true
  if (/\btool_call(s)?\b/.test(t)) return true
  if (/\bprocess_message\s*\(/.test(t)) return true
  if (/\breply_message\s*[:=]/.test(t)) return true
  // bare JSON object as the entire message (very likely a tool dump)
  const trimmed = text.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"(action|reply_message|amount|category)"/.test(trimmed)) return true
  return false
}

/**
 * Saneamento de saída: remove fragmentos técnicos que possam ter vazado em texto livre.
 * Se o que sobrar ficar vazio/curto demais, retorna null (caller deve aplicar fallback humano).
 */
function sanitizeOutgoingText(text: string | null | undefined): string | null {
  if (!text) return null
  let out = text
  // Bare JSON dumps → discard (let fallback handle)
  const trimmed = out.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"(action|reply_message|amount|category)"/.test(trimmed)) {
    return null
  }
  // Remove pseudo-tool calls (greedy enough to also catch nested parens)
  out = out.replace(/print\s*\([^)]*\)\s*\)?/gi, '')
  out = out.replace(/default_api\.[a-zA-Z_]+\s*\([^)]*\)\s*\)?/gi, '')
  out = out.replace(/\bregister_(income|expense|multiple|card_expense)\s*\([^)]*\)\s*\)?/gi, '')
  out = out.replace(/\bprocess_message\s*\([^)]*\)\s*\)?/gi, '')
  // Remove control tokens leaked from the model
  out = out.replace(/<\/?ctrl\d*[^>]*>/gi, '')
  // Remove standalone "tool_calls", "reply_message:" preamble lines
  out = out.replace(/^\s*reply_message\s*[:=].*$/gim, '')
  out = out.replace(/^\s*tool_calls?\s*[:=].*$/gim, '')
  // Remove leftover stray fragments like "print()", "()", lone parens
  out = out.replace(/\bprint\s*\(\s*\)/gi, '')
  out = out.replace(/^\s*[(){}\[\];,]+\s*$/gm, '')
  out = out.replace(/\s{3,}/g, ' ').trim()
  if (!out || out.length < 3) return null
  return out
}

/**
 * FONTE ÚNICA DE VERDADE para confirmações de registro via WhatsApp.
 * Recebe os dados normalizados do registro e devolve o recibo completo
 * (visual forte + menu numérico [1][2][3][4]).
 *
 * Use SEMPRE esta função em vez de montar strings ad-hoc como
 * "💸 *Despesa registrada*: R$X em ...". Não há outra fonte aceitável.
 */
function buildReceipt(opts: {
  type: 'expense' | 'income' | 'investment' | 'goal_contribution'
  amount: number
  category?: string | null
  subcategory?: string | null
  description?: string | null
  cardName?: string | null
  billingMonth?: string | null
  dueDate?: string | null
  purchaseDate?: string | null
  isPaid?: boolean
  isRecurring?: boolean
  installment?: {
    current: number
    total: number
    amountPerInstallment?: number | null
    amountTotal?: number | null
  } | null
  extraNote?: string | null
}): string {
  // Normaliza category/subcategory para display (capitaliza slugs como "alimentacao")
  const cat = opts.category ? displayCategory(opts.category) : null
  const sub = opts.subcategory ? displayCategory(opts.subcategory) : null
  const payload: RegistrationPayload = {
    type: opts.type,
    amount: opts.amount,
    category: cat,
    subcategory: sub,
    description: opts.description || null,
    cardName: opts.cardName || null,
    billingMonth: opts.billingMonth || null,
    dueDate: opts.dueDate || null,
    purchaseDate: opts.purchaseDate || null,
    isPaid: opts.isPaid,
    isRecurring: opts.isRecurring,
    installment: opts.installment || null,
  }
  let receipt = renderRegistrationReceipt(payload) + conversationalActionsHint('register', {
    hasCard: !!(payload.cardName && payload.billingMonth),
  })
  if (opts.extraNote) {
    // injeta nota extra antes do hint conversacional, quando presente
    const menuMarker = '\n\n━━━━━━━━━━━━━━━'
    const idx = receipt.indexOf(menuMarker)
    if (idx >= 0) {
      receipt = receipt.slice(0, idx) + `\n_${opts.extraNote}_` + receipt.slice(idx)
    } else {
      receipt += `\n_${opts.extraNote}_`
    }
  }
  return receipt
}

async function buildPersistedSingleReceipt(args: {
  supabase: any
  table: 'contas_pagar' | 'contas_receber'
  id: string
  fallback: {
    type: 'expense' | 'income' | 'investment' | 'goal_contribution'
    amount: number
    category?: string | null
    subcategory?: string | null
    description?: string | null
    cardName?: string | null
    billingMonth?: string | null
    purchaseDate?: string | null
    dueDate?: string | null
    isPaid?: boolean
    isRecurring?: boolean
    installment?: {
      current: number
      total: number
      amountPerInstallment?: number | null
      amountTotal?: number | null
    } | null
  }
}): Promise<{ receipt: string; snapshot: Record<string, unknown> | null }> {
  const baseSnapshot: Record<string, unknown> = {
    descricao: args.fallback.description ?? null,
    valor: args.fallback.amount,
    categoria: args.fallback.category ?? null,
    subcategoria: args.fallback.subcategory ?? null,
  }

  if (args.table === 'contas_receber') {
    const { data } = await args.supabase
      .from('contas_receber')
      .select('descricao, valor, categoria, subcategoria, data_vencimento, status, created_at, user_id')
      .eq('id', args.id)
      .maybeSingle()

    const amount = Number(data?.valor ?? args.fallback.amount ?? 0)
    const category = data?.categoria ?? args.fallback.category ?? null
    const subcategory = data?.subcategoria ?? args.fallback.subcategory ?? null
    const description = data?.descricao ?? args.fallback.description ?? null
    const dueDate = data?.data_vencimento ?? args.fallback.dueDate ?? null
    const isPaid = args.fallback.isPaid ?? (data?.status === 'recebido')

    return {
      receipt: buildReceipt({
        ...args.fallback,
        amount,
        category,
        subcategory,
        description,
      purchaseDate: null,
        dueDate,
        isPaid,
      }),
      snapshot: {
        ...baseSnapshot,
        descricao: description,
        valor: amount,
        categoria: category,
        subcategoria: subcategory,
        data_vencimento: dueDate,
        status: data?.status ?? (isPaid ? 'recebido' : 'pendente'),
        user_id: data?.user_id ?? null,
        created_at: data?.created_at ?? new Date().toISOString(),
      },
    }
  }

  const { data } = await args.supabase
    .from('contas_pagar')
    .select('descricao, valor, categoria, subcategoria, data_vencimento, data_compra, billing_month, credit_card_id, total_parcelas, parcela_atual, recorrente, status, created_at, user_id, origin_transaction_id')
    .eq('id', args.id)
    .maybeSingle()

  let cardName = args.fallback.cardName ?? null
  if (!cardName && data?.credit_card_id) {
    const { data: card } = await args.supabase
      .from('credit_cards')
      .select('name')
      .eq('id', data.credit_card_id)
      .maybeSingle()
    cardName = card?.name ?? null
  }

  let amount = Number(data?.valor ?? args.fallback.amount ?? 0)
  const category = data?.categoria ?? args.fallback.category ?? null
  const subcategory = data?.subcategoria ?? args.fallback.subcategory ?? null
  const description = data?.descricao ?? args.fallback.description ?? null
  const billingMonth = data?.billing_month ?? args.fallback.billingMonth ?? null
  const purchaseDate = data?.data_compra ?? args.fallback.purchaseDate ?? null
  const dueDate = data?.data_vencimento ?? args.fallback.dueDate ?? null
  const isPaid = args.fallback.isPaid ?? (data?.status === 'pago')
  let totalAmountFromOrigin: number | null = null
  if (data?.origin_transaction_id) {
    const { data: originTx } = await args.supabase
      .from('transactions')
      .select('amount')
      .eq('id', data.origin_transaction_id)
      .maybeSingle()
    totalAmountFromOrigin = originTx?.amount != null ? Number(originTx.amount) : null
  }
  const installment = data?.total_parcelas && data.total_parcelas > 1
    ? {
      current: data.parcela_atual || 1,
      total: data.total_parcelas,
      amountPerInstallment: Number(data?.valor ?? 0),
      amountTotal: totalAmountFromOrigin ?? args.fallback.installment?.amountTotal ?? args.fallback.amount ?? null,
    }
    : (args.fallback.installment ?? null)
  if (installment?.amountTotal != null) amount = Number(installment.amountTotal)

  return {
    receipt: buildReceipt({
      ...args.fallback,
      amount,
      category,
      subcategory,
      description,
      cardName,
      billingMonth,
      purchaseDate,
      dueDate,
      isPaid,
      isRecurring: args.fallback.isRecurring ?? !!data?.recorrente,
      installment,
    }),
    snapshot: {
      ...baseSnapshot,
      descricao: description,
        valor: Number(data?.valor ?? args.fallback.amount ?? 0),
      categoria: category,
      subcategoria: subcategory,
      credit_card_id: data?.credit_card_id ?? null,
      credit_card_name: cardName,
      billing_month: billingMonth,
      data_compra: data?.data_compra ?? null,
      data_vencimento: dueDate,
      total_parcelas: data?.total_parcelas ?? installment?.total ?? null,
      parcela_atual: data?.parcela_atual ?? installment?.current ?? null,
      recorrente: data?.recorrente ?? null,
      status: data?.status ?? (isPaid ? 'pago' : 'pendente'),
      user_id: data?.user_id ?? null,
      created_at: data?.created_at ?? new Date().toISOString(),
    },
  }
}

async function appendPostRegistrationIntelligence(args: {
  supabase: any
  organizationId: string
  phone: string
  reply: string
  userId?: string | null
  items: Array<{
    id?: string | null
    type: 'expense' | 'income'
    amount: number
    category?: string | null
    subcategory?: string | null
    credit_card_id?: string | null
    credit_card_name?: string | null
    credit_limit?: number | null
    billing_month?: string | null
    description?: string | null
  }>
  usageWarning?: { name?: string | null; pct: number; limit: number } | null
}): Promise<{ reply: string; menu: LastMenuOption[] | null; budgetAlertMeta: { category: string; categoryDisplay: string; pct: number } | null }> {
  let reply = args.reply
  const alertTextByKey = new Map<string, { text: string; priority: number }>()
  let selectedBudgetMenu: LastMenuOption[] | null = null
  let selectedBudgetMeta: { category: string; categoryDisplay: string; pct: number } | null = null
  let selectedBudgetPriority = Number.NEGATIVE_INFINITY

  for (const item of args.items) {
    if (item.type !== 'expense') continue
    try {
      const alertsOut = await buildPostRegistrationAlerts(args.supabase, args.organizationId, {
        amount: Number(item.amount || 0),
        category: item.category ? String(item.category) : null,
        subcategory: item.subcategory ? String(item.subcategory) : null,
        credit_card_id: item.credit_card_id ? String(item.credit_card_id) : null,
        credit_card_name: item.credit_card_name ? String(item.credit_card_name) : null,
        credit_limit: item.credit_limit != null ? Number(item.credit_limit) : null,
        billing_month: item.billing_month ? String(item.billing_month) : null,
        description: item.description ? String(item.description) : null,
        today: todayBRT(),
        excludeId: item.id ? String(item.id) : null,
        user_id: args.userId ?? null,
        phone: args.phone ?? null,
      })

      if (alertsOut?.text) {
        const lines = alertsOut.text
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => /^(⛔|⚠️|📊|♻️|💸|📈|🔁|⚡)/.test(line))
        for (const line of lines) {
          const key = line.replace(/\d+/g, '#')
          const priority = line.startsWith('⛔') ? 0 : line.startsWith('⚠️') ? 1 : line.startsWith('♻️') ? 2 : 3
          const prev = alertTextByKey.get(key)
          if (!prev || priority < prev.priority) {
            alertTextByKey.set(key, { text: line, priority })
          }
        }
      }

      if (alertsOut?.menu?.length) {
        const pct = Number(alertsOut.menu_context?.pct || 0)
        if (pct > selectedBudgetPriority) {
          selectedBudgetPriority = pct
          selectedBudgetMenu = alertsOut.menu
          selectedBudgetMeta = alertsOut.menu_context || null
        }
      }
    } catch (e) {
      console.warn('⚠️ post-registration intelligence item failed:', e instanceof Error ? e.message : e)
    }
  }

  const mergedAlerts = [...alertTextByKey.values()]
    .sort((a, b) => a.priority - b.priority)
    .slice(0, 3)
    .map((entry) => entry.text)
  if (mergedAlerts.length > 0) {
    reply += `\n\n━━━━━━━━━━━━━━━\n💡 *Observação*\n${mergedAlerts.join('\n')}`
  }

  if (args.usageWarning) {
    reply += `\n\n${v2RenderUsagePreWarning(args.usageWarning)}`
  }

  try {
    const { data: milestoneKind } = await args.supabase.rpc('is_milestone', { p_org_id: args.organizationId })
    if (milestoneKind) reply += v2RenderMilestoneReached(milestoneKind as any)
  } catch (e) {
    console.warn('⚠️ post-registration milestone failed:', e instanceof Error ? e.message : e)
  }

  return { reply, menu: selectedBudgetMenu, budgetAlertMeta: selectedBudgetMeta }
}

function buildUsageWarning(pct: number | null | undefined, limit: number | null | undefined, name?: string | null) {
  const safePct = Number(pct || 0)
  const safeLimit = Number(limit || 0)
  if (!safeLimit || safePct < 80 || safePct >= 100) return null
  return { name: name || null, pct: safePct, limit: safeLimit }
}

function roundUpToNextMinute(date: Date): Date {
  const rounded = new Date(date)
  if (rounded.getUTCSeconds() > 0 || rounded.getUTCMilliseconds() > 0) {
    rounded.setUTCMinutes(rounded.getUTCMinutes() + 1)
  }
  rounded.setUTCSeconds(0, 0)
  return rounded
}

function buildBatchAutoConfirmTiming(baseDate = new Date()) {
  const previewSentAt = new Date(baseDate)
  const notBeforeAt = new Date(previewSentAt.getTime() + 60 * 1000)
  const scheduledFor = roundUpToNextMinute(notBeforeAt)
  return {
    previewSentAt: previewSentAt.toISOString(),
    notBeforeAt: notBeforeAt.toISOString(),
    scheduledFor: scheduledFor.toISOString(),
  }
}

async function persistBatchDraftReview(args: {
  supabase: any
  phone: string
  organizationId: string
  draft: ReturnType<typeof buildBatchDraft>
  timing: ReturnType<typeof buildBatchAutoConfirmTiming>
}): Promise<void> {
  const nowIso = args.timing.previewSentAt
  await args.supabase
    .from('whatsapp_conversation_state')
    .upsert({
      phone: args.phone,
      organization_id: args.organizationId,
      last_entry_id: null,
      last_entry_table: null,
      last_entry_snapshot: { kind: 'batch_draft', draft_id: args.draft.draft_id, item_count: args.draft.items.length },
      menu_state: 'awaiting_batch_confirm',
      menu_payload: {
        batch_draft: args.draft,
        batch_preview_sent_at: args.timing.previewSentAt,
        batch_auto_confirm_at: args.timing.notBeforeAt,
        batch_auto_confirm_not_before_at: args.timing.notBeforeAt,
        batch_auto_confirm_scheduled_for: args.timing.scheduledFor,
        batch_auto_confirmed_at: null,
        batch_resolution_policy: 'auto_confirm_after_1m',
        batch_auto_confirm_job_name: null,
        batch_auto_confirm_action_id: null,
      },
      expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      updated_at: nowIso,
    }, { onConflict: 'phone' })
}

async function scheduleBatchAutoConfirm(args: {
  supabase: any
  phone: string
  organizationId: string
  draft: BatchDraft
  triggerAt: string
  notBeforeAt: string
}): Promise<{ actionId: string | null; jobName: string | null }> {
  try {
    console.log('[batch_auto_confirm_schedule_requested]', JSON.stringify({
      phone: args.phone,
      draft_id: args.draft.draft_id,
      trigger_at: args.triggerAt,
      not_before_at: args.notBeforeAt,
      organization_id: args.organizationId,
    }))

    const functionUrl = `${Deno.env.get('SUPABASE_URL')!}/functions/v1/process-whatsapp-auto-confirm`
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
    if (!anonKey) throw new Error('SUPABASE_ANON_KEY missing')

    const { data, error } = await args.supabase.rpc('schedule_whatsapp_batch_auto_confirm', {
      p_organization_id: args.organizationId,
      p_phone: args.phone,
      p_draft_id: args.draft.draft_id,
      p_run_at: args.triggerAt,
      p_payload: {
        phone: args.phone,
        draft_id: args.draft.draft_id,
        trigger_at: args.triggerAt,
        not_before_at: args.notBeforeAt,
        source: 'process_whatsapp',
      },
      p_function_url: functionUrl,
      p_anon_key: anonKey,
    })

    if (error) throw error
    const scheduled = Array.isArray(data) ? data[0] : data
    const actionId = scheduled?.action_id ? String(scheduled.action_id) : null
    const jobName = scheduled?.job_name ? String(scheduled.job_name) : null

    console.log('[batch_auto_confirm_scheduled]', JSON.stringify({
      phone: args.phone,
      draft_id: args.draft.draft_id,
      action_id: actionId,
      job_name: jobName,
      trigger_at: args.triggerAt,
      not_before_at: args.notBeforeAt,
    }))

    return { actionId, jobName }
  } catch (e) {
    console.warn('[batch_auto_confirm_schedule_failed]', e instanceof Error ? e.message : e)
    return { actionId: null, jobName: null }
  }
}

async function cancelBatchAutoConfirm(args: {
  supabase: any
  phone: string
  organizationId: string
  reason: string
}): Promise<boolean> {
  const state = await readState(args.supabase, args.phone)
  if (!state || state.organization_id !== args.organizationId) return false

  const meta = getPendingBatchMetadata(state)
  if (!meta.batch_auto_confirm_action_id) return false

  const { data, error } = await args.supabase.rpc('cancel_whatsapp_scheduled_action', {
    p_action_id: meta.batch_auto_confirm_action_id,
    p_reason: args.reason,
  })
  if (error) {
    console.warn('[batch_auto_confirm_cancel_failed]', error.message)
    return false
  }

  console.log('[batch_auto_confirm_cancelled]', JSON.stringify({
    phone: args.phone,
    action_id: meta.batch_auto_confirm_action_id,
    job_name: meta.batch_auto_confirm_job_name,
    reason: args.reason,
    cancelled: !!data,
  }))

  await writeState(args.supabase, args.phone, args.organizationId, {
    menu_state: state.menu_state,
    menu_payload: {
      ...state.menu_payload,
      batch_auto_confirm_job_name: null,
      batch_auto_confirm_action_id: null,
    },
  })

  return !!data
}

async function triggerPendingBatchLifecycle(args: {
  supabase: any
  phone: string
  instance: string | null
  organizationId: string
  inboundText: string
  draft: BatchDraft
  timing: ReturnType<typeof buildBatchAutoConfirmTiming>
  messageId?: string
  mediaType?: string | null
  metadata?: Record<string, unknown>
}): Promise<void> {
  const scheduled = await scheduleBatchAutoConfirm({
    supabase: args.supabase,
    phone: args.phone,
    organizationId: args.organizationId,
    draft: args.draft,
    triggerAt: args.timing.scheduledFor,
    notBeforeAt: args.timing.notBeforeAt,
  })

  const state = await readState(args.supabase, args.phone)
  await writeState(args.supabase, args.phone, args.organizationId, {
    menu_state: 'awaiting_batch_confirm',
    menu_payload: {
      ...(state?.menu_payload || {}),
      batch_auto_confirm_at: args.timing.notBeforeAt,
      batch_auto_confirm_not_before_at: args.timing.notBeforeAt,
      batch_auto_confirm_scheduled_for: args.timing.scheduledFor,
      batch_auto_confirm_action_id: scheduled.actionId,
      batch_auto_confirm_job_name: scheduled.jobName,
    },
  })
}

async function maybeHandlePendingBatchFollowUp(args: {
  supabase: any
  phone: string
  instance: string
  messageId?: string | null
  kind?: 'auto_confirm' | null
}): Promise<{ handled: boolean; action?: string; reply?: string }> {
  const state = await readState(args.supabase, args.phone)
  const draft = coerceBatchDraft(state?.menu_payload?.batch_draft)
  if (!state || !draft) return { handled: false }

  if (state.menu_state !== 'awaiting_batch_confirm') {
    console.log('[batch_auto_confirm_executor_skipped_state_changed]', JSON.stringify({
      phone: args.phone,
      draft_id: draft.draft_id,
      action_id: getPendingBatchMetadata(state).batch_auto_confirm_action_id,
      menu_state: state.menu_state,
      kind: args.kind ?? null,
    }))
    return { handled: false }
  }

  const meta = getPendingBatchMetadata(state)
  const autoConfirmAt = meta.batch_auto_confirm_at ? new Date(meta.batch_auto_confirm_at).getTime() : null
  const autoConfirmedAt = meta.batch_auto_confirmed_at ? new Date(meta.batch_auto_confirmed_at).getTime() : null

  if (args.kind !== 'auto_confirm' || autoConfirmedAt) {
    return { handled: false, action: autoConfirmedAt ? 'batch_auto_confirm_noop_already_resolved' : undefined }
  }

  if (!autoConfirmAt) {
    console.warn('[batch_auto_confirm_missing_state]', JSON.stringify({
      phone: args.phone,
      draft_id: draft.draft_id,
      action_id: meta.batch_auto_confirm_action_id,
      menu_state: state.menu_state,
    }))
    return { handled: false, action: 'batch_auto_confirm_noop_missing_state' }
  }

  if (Date.now() < autoConfirmAt) {
    console.warn('[batch_auto_confirm_not_due]', JSON.stringify({
      phone: args.phone,
      draft_id: draft.draft_id,
      action_id: meta.batch_auto_confirm_action_id,
      batch_auto_confirm_at: meta.batch_auto_confirm_at,
      batch_auto_confirm_scheduled_for: meta.batch_auto_confirm_scheduled_for,
      now: new Date().toISOString(),
    }))
    return { handled: false, action: 'batch_auto_confirm_noop_not_due' }
  }

  console.log('[batch_auto_confirm_due]', JSON.stringify({
    phone: args.phone,
    auto_confirm_at: meta.batch_auto_confirm_at,
    batch_auto_confirm_scheduled_for: meta.batch_auto_confirm_scheduled_for,
    now: new Date().toISOString(),
    draft_id: draft.draft_id,
    action_id: meta.batch_auto_confirm_action_id,
    menu_state: state.menu_state,
  }))

  const phoneUser = await resolvePhoneUser(args.supabase, args.phone, state.organization_id)
  if (!phoneUser.orgId || !phoneUser.userId) {
    console.warn('[batch_auto_confirm_missing_actor]', JSON.stringify({
      phone: args.phone,
      draft_id: draft.draft_id,
      action_id: meta.batch_auto_confirm_action_id,
      organization_id: state.organization_id,
    }))
    return { handled: false, action: 'batch_auto_confirm_noop_missing_state' }
  }

  console.log('[batch_auto_confirm_commit_started]', JSON.stringify({
    phone: args.phone,
    draft_id: draft.draft_id,
    action_id: meta.batch_auto_confirm_action_id,
    menu_state: state.menu_state,
    batch_auto_confirm_at: meta.batch_auto_confirm_at,
    now: new Date().toISOString(),
  }))

  let committed: Awaited<ReturnType<typeof commitBatchDraftReview>>
  try {
    committed = await commitBatchDraftReview({
      supabase: args.supabase,
      draft,
      orgId: phoneUser.orgId,
      userId: phoneUser.userId,
      orgType: phoneUser.orgType,
      isOrgOwner: phoneUser.isOrgOwner,
      phone: args.phone,
      rawMessage: draft.items.map((item) => item.source_excerpt).filter(Boolean).join('\n') || null,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'batch_auto_confirm_commit_exception'
    console.error('[batch_auto_confirm_commit_exception]', JSON.stringify({
      phone: args.phone,
      draft_id: draft.draft_id,
      action_id: meta.batch_auto_confirm_action_id,
      reason,
    }))

    if (meta.batch_auto_confirm_action_id) {
      await args.supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: meta.batch_auto_confirm_action_id,
        p_error: reason,
      })
    }

    await writeState(args.supabase, args.phone, state.organization_id, {
      menu_state: state.menu_state,
      menu_payload: {
        ...state.menu_payload,
        batch_auto_confirm_action_id: null,
        batch_auto_confirm_job_name: null,
      },
    })

    return {
      handled: true,
      action: 'batch_confirm_failed',
      reply: 'Tive um problema ao salvar esse lote automaticamente 😅 Me responde *[1]*, *[2]* ou *[3]* que eu continuo daqui.',
    }
  }

  if (meta.batch_auto_confirm_action_id) {
    if (committed.ok) {
      await args.supabase.rpc('mark_whatsapp_scheduled_action_executed', { p_action_id: meta.batch_auto_confirm_action_id })
    } else {
      await args.supabase.rpc('mark_whatsapp_scheduled_action_failed', { p_action_id: meta.batch_auto_confirm_action_id, p_error: committed.reply || 'batch_confirm_failed' })
    }
  }

  console.log(committed.ok ? '[batch_auto_confirm_commit_succeeded]' : '[batch_auto_confirm_commit_failed]', JSON.stringify({
    phone: args.phone,
    draft_id: draft.draft_id,
    action_id: meta.batch_auto_confirm_action_id,
    menu_state: state.menu_state,
    batch_auto_confirm_at: meta.batch_auto_confirm_at,
    now: new Date().toISOString(),
    error: committed.ok ? null : (committed.reply || 'batch_confirm_failed'),
  }))

  const receipt = committed.replyPlain || committed.reply || getRandomError('db_error')
  const reply = committed.ok ? formatAutoConfirmedBatchMessage(receipt) : receipt
  await writeState(args.supabase, args.phone, state.organization_id, {
    last_entry_id: committed.lastEntry?.id ?? state.last_entry_id,
    last_entry_table: committed.lastEntry?.table ?? state.last_entry_table,
    last_entry_snapshot: committed.lastEntry?.snapshot ?? state.last_entry_snapshot,
    menu_state: committed.ok ? null : state.menu_state,
    menu_payload: committed.ok
      ? { ...state.menu_payload, batch_auto_confirmed_at: new Date().toISOString(), batch_auto_confirm_action_id: null, batch_auto_confirm_job_name: null }
      : state.menu_payload,
  })
  await finalizeCommittedBatch({
    supabase: args.supabase,
    instance: args.instance,
    phone: args.phone,
    organizationId: phoneUser.orgId,
    inboundText: '[batch_follow_up_auto_confirm]',
    reply,
    committed,
    action: committed.ok ? 'batch_auto_confirm_commit' : 'batch_confirm_failed',
    messageId: args.messageId || undefined,
  })
  return { handled: true, action: committed.ok ? 'batch_auto_confirm_commit' : 'batch_confirm_failed', reply }
}


function logBatchDraftPreviewDiagnostics(args: {
  source: 'pipeline_v2_handoff' | 'legacy_batch_override'
  phone: string
  organizationId: string | null | undefined
  traceId?: string | null
  draft: BatchDraft
  renderedPreview: string
}): void {
  const summary = args.draft.items.map((item) => ({
    item_id: item.item_id,
    type: item.type,
    card_name: item.card_name ?? null,
    billing_month: item.billing_month ?? null,
    due_date: item.due_date ?? null,
    installments: item.installments,
  }))

  console.log('[batch_preview_diagnostics]', JSON.stringify({
    source: args.source,
    phone: args.phone,
    organization_id: args.organizationId ?? null,
    trace_id: args.traceId ?? null,
    item_count: args.draft.items.length,
    enriched_item_count: summary.filter((item) => item.card_name || item.billing_month || item.due_date).length,
    rendered_has_card_line: args.renderedPreview.includes('💳'),
    rendered_has_due_date_line: args.renderedPreview.includes('📅 Vencimento:'),
    summary,
  }))
}

function addMonthsToIso(baseDate: string, months: number): string {
  const [year, month, day] = baseDate.split('-').map(Number)
  const date = new Date(Date.UTC(year, (month || 1) - 1 + months, day || 1))
  return date.toISOString().slice(0, 10)
}

async function commitBatchDraftReview(args: {
  supabase: any
  draft: BatchDraft
  orgId: string
  userId: string
  orgType?: string | null
  isOrgOwner?: boolean
  phone: string
  rawMessage?: string | null
}) {
  return commitReviewBatchDraft(args)
}

async function finalizeCommittedBatch(args: {
  supabase: any
  instance: string
  phone: string
  organizationId: string
  userId?: string
  inboundText: string
  reply: string
  committed: {
    ok: boolean
    batchItems?: Array<Record<string, unknown>>
    lastEntry?: { id: string; table: 'contas_pagar' | 'contas_receber'; snapshot: any }
  }
  action: 'batch_confirm_commit' | 'batch_auto_confirm_commit' | 'batch_confirm_failed'
  messageId?: string
  cancelScheduledAutoConfirm?: boolean
}): Promise<void> {
  let finalReply = args.reply
  let contextualBudgetMenu: LastMenuOption[] | null = null
  let budgetAlertMeta: { category: string; categoryDisplay: string; pct: number } | null = null

  if (args.committed.ok && args.organizationId && args.committed.batchItems?.length) {
    try {
      const enriched = await appendPostRegistrationIntelligence({
        supabase: args.supabase,
        organizationId: args.organizationId,
        phone: args.phone,
        reply: finalReply,
        userId: args.userId,
        items: args.committed.batchItems.map((item) => ({
          id: item.id ? String(item.id) : null,
          type: item.type === 'income' ? 'income' : 'expense',
          amount: Number(item.amount || 0),
          category: item.category ? String(item.category) : null,
          subcategory: item.subcategory ? String(item.subcategory) : null,
          credit_card_id: item.card_id ? String(item.card_id) : null,
          credit_card_name: item.card_name ? String(item.card_name) : null,
          credit_limit: item.credit_limit != null ? Number(item.credit_limit) : null,
          billing_month: item.billing_month ? String(item.billing_month) : null,
          description: item.description ? String(item.description) : null,
        })),
      })
      finalReply = enriched.reply
      contextualBudgetMenu = enriched.menu
      budgetAlertMeta = enriched.budgetAlertMeta
    } catch (e) {
      console.warn('⚠️ batch finalize alerts failed:', e instanceof Error ? e.message : e)
    }
  }

  if (args.committed.ok && args.committed.lastEntry) {
    try {
      if (args.cancelScheduledAutoConfirm) {
        await cancelBatchAutoConfirm({
          supabase: args.supabase,
          phone: args.phone,
          organizationId: args.organizationId,
          reason: args.action,
        })
      }
      await recordLastEntry(args.supabase, args.phone, args.organizationId, args.committed.lastEntry)
      const hasAnyCard = (args.committed.batchItems || []).some((item) => !!item.has_card)
      const batchMenuOptions: LastMenuOption[] = [
        { n: 1, action: 'batch_edit', label: 'Editar item' },
        { n: 2, action: 'batch_cancel', label: 'Cancelar item' },
        { n: 3, action: 'batch_change_category', label: 'Mudar categoria' },
        { n: 4, action: 'batch_change_subcategory', label: 'Mudar subcategoria' },
      ]
      if (hasAnyCard) batchMenuOptions.push({ n: 5, action: 'batch_move_invoice', label: 'Mover pra outra fatura' })
      await recordLastMenu(args.supabase, args.phone, args.organizationId, {
        source: 'batch_recorded',
        options: batchMenuOptions,
      })
      if (contextualBudgetMenu?.length) {
        await recordLastMenu(args.supabase, args.phone, args.organizationId, {
          source: 'budget_alert',
          options: contextualBudgetMenu,
        })
      }
    } catch (e) {
      console.warn('⚠️ batch finalize recordLastEntry/recordLastMenu failed:', e instanceof Error ? e.message : e)
    }
  }

  await sendOnceOutbound({ instance: args.instance, phone: args.phone, text: finalReply, kind: 'final_receipt', messageId: args.messageId ?? null })
  await saveConversation(
    args.supabase,
    args.phone,
    args.organizationId,
    args.inboundText,
    finalReply,
    null,
    { action: budgetAlertMeta ? 'budget_alert' : args.action, inserted_count: args.committed.batchItems?.length || 0, ...(budgetAlertMeta ? { budget_alert: budgetAlertMeta } : {}) },
    args.messageId || undefined,
  )
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key, x-user-plan',
}

// ─── Accent-insensitive matching ──────────────────────────────────────────────
function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

function normalizeCatalogText(str: string | null | undefined): string {
  return stripAccents(sanitizeFieldValue(str).toLowerCase().trim())
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeSlugText(str: string | null | undefined): string {
  return normalizeCatalogText(str).replace(/\s+/g, '_')
}

// ─── Levenshtein distance for fuzzy matching ──────────────────────────────────
function levenshtein(a: string, b: string): number {
  const an = a.length, bn = b.length
  if (an === 0) return bn
  if (bn === 0) return an
  const matrix: number[][] = Array.from({ length: an + 1 }, (_, i) =>
    Array.from({ length: bn + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )
  for (let i = 1; i <= an; i++) {
    for (let j = 1; j <= bn; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      )
    }
  }
  return matrix[an][bn]
}

// ─── Bank aliases for Brazilian banks ─────────────────────────────────────────
const BANK_ALIASES: Record<string, string[]> = {
  'bb': ['banco do brasil', 'ourocard', 'bb elo', 'bb visa', 'bb master'],
  'itau': ['itaucard', 'itau', 'itaú', 'credicard'],
  'bradesco': ['bradescard', 'bradesco'],
  'caixa': ['caixa economica', 'caixa'],
  'nubank': ['nu', 'nubank', 'roxinho'],
  'inter': ['banco inter', 'inter'],
  'santander': ['santander'],
  'c6': ['c6 bank', 'c6'],
  'pan': ['banco pan', 'pan'],
  'original': ['banco original', 'original'],
  'safra': ['banco safra', 'safra'],
  'btg': ['btg pactual', 'btg'],
  'xp': ['xp investimentos', 'xp'],
}

// ─── Billing month calculation ────────────────────────────────────────────────
function calcBillingMonth(purchaseDate: string, closingDay: number): string {
  const d = new Date(purchaseDate + 'T00:00:00Z')
  let month = d.getUTCMonth() + 1
  let year = d.getUTCFullYear()
  if (d.getUTCDate() > closingDay) month += 1
  if (month > 12) { year += Math.floor((month - 1) / 12); month = ((month - 1) % 12) + 1 }
  return `${year}-${String(month).padStart(2, '0')}`
}

const MONTH_NAMES = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro']

function billingLabel(billingMonth: string | null): string {
  if (!billingMonth) return ''
  const [y, m] = billingMonth.split('-').map(Number)
  return `${MONTH_NAMES[m - 1]} de ${y}`
}

function billingProximityWarning(purchaseDate: string, closingDay: number, cardName: string): string {
  const d = new Date(purchaseDate + 'T00:00:00Z')
  const day = d.getUTCDate()
  const diff = closingDay - day
  if (diff >= 0 && diff <= 2) {
    return `\n⚠️ *${cardName}* fecha dia ${closingDay} — essa compra entra na fatura atual.`
  }
  if (diff < 0 && diff >= -2) {
    return `\n⚠️ *${cardName}* fechou dia ${closingDay} — essa compra vai para a próxima fatura.`
  }
  return ''
}

// ─── Category validation (dynamic, loaded from DB) ─────────────────────────────

// Hardcoded fallbacks — used only when DB is unavailable.
// Espelham o catálogo nativo enxuto (src/lib/categories.ts).
const FALLBACK_VALID_CATEGORIES = new Set([
  'alimentacao','transporte','moradia','saude','educacao',
  'lazer','servicos','impostos','seguros','pessoal','pet',
  'material','financeiro','compras','outros',
  'salario','investimentos','receita',
  'recebimento','outros_receita'
])

const FALLBACK_DISPLAY_LABELS: Record<string, string> = {
  alimentacao: 'Alimentação', transporte: 'Transporte',
  moradia: 'Moradia', saude: 'Saúde', educacao: 'Educação', lazer: 'Lazer',
  servicos: 'Serviços', impostos: 'Impostos',
  seguros: 'Seguros', pessoal: 'Pessoal', pet: 'Pet', material: 'Material',
  financeiro: 'Financeiro', compras: 'Compras', outros: 'Outros',
  salario: 'Salário',
  investimentos: 'Investimentos', receita: 'Receita',
  recebimento: 'Recebimento', outros_receita: 'Outros',
}

const FALLBACK_LABEL_TO_KEY: Record<string, string> = {
  'alimentação': 'alimentacao', 'alimentacao': 'alimentacao',
  'transporte': 'transporte',
  'veículo': 'transporte', 'veiculo': 'transporte',
  'moradia': 'moradia',
  'saúde': 'saude', 'saude': 'saude',
  'educação': 'educacao', 'educacao': 'educacao',
  'lazer': 'lazer',
  'vestuário': 'compras', 'vestuario': 'compras',
  'serviços': 'servicos', 'servicos': 'servicos',
  'impostos': 'impostos',
  'seguros': 'seguros',
  'pessoal': 'pessoal',
  'pet': 'pet',
  'material': 'material',
  'hospedagem': 'lazer',
  'financeiro': 'financeiro',
  'compras': 'compras',
  'outros': 'outros',
  'salário': 'salario', 'salario': 'salario',
  'freelance': 'receita',
  'vendas': 'receita',
  'investimentos': 'investimentos',
  'receita': 'receita',
  'recebimento': 'recebimento',
  'outros_receita': 'outros_receita',
  'viagem': 'lazer',
  'combustível': 'transporte', 'combustivel': 'transporte',
  'assinatura': 'servicos',
  'manutenção': 'servicos', 'manutencao': 'servicos',
  'comunicação': 'moradia', 'comunicacao': 'moradia',
  'plano de saude': 'saude', 'plano de saúde': 'saude',
  'cartao de credito': 'financeiro', 'cartão de crédito': 'financeiro',
}

const FALLBACK_SUBCATEGORIES: Record<string, string[]> = {
  alimentacao: ['Restaurante', 'Supermercado', 'Lanche', 'Delivery', 'Padaria'],
  transporte: ['Combustível', 'Uber/Taxi', 'Ônibus', 'Metrô', 'Estacionamento', 'Pedágio', 'Manutenção do veículo', 'Lavagem', 'Pneus', 'Acessórios do veículo', 'Multas', 'Licenciamento', 'Passagem Aérea', 'Fretado'],
  moradia: ['Aluguel', 'Condomínio', 'Energia', 'Água', 'Gás', 'Internet', 'Telefone e celular', 'Manutenção residencial', 'IPTU'],
  saude: ['Farmácia', 'Consulta', 'Exame', 'Dentista', 'Terapia', 'Plano de Saúde', 'Academia'],
  educacao: ['Escola', 'Mensalidade', 'Curso', 'Material Escolar', 'Livros'],
  lazer: ['Viagem', 'Hospedagem', 'Cinema', 'Jogos', 'Eventos', 'Hobbies'],
  compras: ['Roupas', 'Calçados', 'Acessórios', 'Eletrônicos', 'Casa e decoração', 'Compras online'],
  servicos: ['Assinatura', 'Software', 'Manutenção', 'Limpeza', 'Profissionais'],
  impostos: ['IRPF', 'IPVA', 'ICMS', 'ISS', 'INSS', 'DAS / Simples', 'Outros Impostos'],
  seguros: ['Veicular', 'Residencial', 'Vida', 'Saúde'],
  pessoal: ['Beleza', 'Cabeleireiro', 'Presentes', 'Doações'],
  pet: ['Ração', 'Veterinário', 'Banho e tosa', 'Acessórios pet'],
  material: ['Escritório', 'Construção', 'Outros'],
  financeiro: ['Empréstimo', 'Financiamento', 'Consórcio', 'Juros', 'Amortização', 'Cartão de Crédito (fatura)', 'Tarifas bancárias', 'Previdência'],
  outros: ['Sem categoria específica'],
  salario: ['CLT', 'Pró-labore', '13º', 'Férias', 'Aposentadoria e pensão'],
  investimentos: ['Dividendos', 'Rendimentos', 'Juros'],
  receita: ['Serviço', 'Produto', 'Comissão', 'Contrato', 'Consultoria', 'Assinatura'],
  recebimento: ['Reembolso', 'Aluguel recebido', 'Cashback e estorno', 'Presente Recebido', 'Outros'],
  outros_receita: ['Reembolso', 'Presente Recebido', 'Outros'],
}

// Fallback type map (slug → 'pagar' | 'receber') used only when DB lookup fails.
// Mirrors the canonical split in src/lib/categories.ts.
const FALLBACK_CATEGORY_TYPES: Record<string, string> = {
  alimentacao: 'pagar', transporte: 'pagar', moradia: 'pagar',
  saude: 'pagar', educacao: 'pagar', lazer: 'pagar', compras: 'pagar',
  servicos: 'pagar', impostos: 'pagar', seguros: 'pagar', pessoal: 'pagar',
  pet: 'pagar', material: 'pagar', financeiro: 'pagar', outros: 'pagar',
  salario: 'receber',
  investimentos: 'receber', receita: 'receber', recebimento: 'receber',
  outros_receita: 'receber',
}

/**
 * Deterministic post-AI sanity check.
 * Catches catastrophic income/expense misclassifications by inspecting the
 * leading verb/noun of the original message, regardless of AI vocabulary.
 *
 * Returns the corrected aiResult (mutated in place) and a `flipped` flag.
 * This is a SAFETY NET — it does not replace AI reasoning, just blocks
 * obvious linguistic contradictions.
 */
function sanityCheckClassification(
  originalMessage: string,
  aiResult: any,
): { flipped: boolean; reason: string | null } {
  if (!aiResult || !originalMessage) return { flipped: false, reason: null }
  // Only consider register-style actions
  const isRegister = aiResult.action === 'register' || aiResult.action === 'register_multiple' || aiResult.action === 'register_income'
  if (!isRegister && !aiResult.type) return { flipped: false, reason: null }

  const text = stripAccents(originalMessage.toLowerCase().trim())
  // Take the first ~6 tokens (leading verb/noun zone)
  const head = text.split(/\s+/).slice(0, 6).join(' ')

  // Strong income leaders (verbs/nouns indicating money came IN)
  const INCOME_LEADERS = /\b(recebi|recebimento|recebido|recebida|entrada|deposito|caiu|entrou|ganhei|creditou|pingou|embolsei|saquei|vendi|honorarios|restituicao|reembolso|cashback|dividend|rendimento)\b/
  // Strong expense leaders (verbs/nouns indicating money went OUT)
  const EXPENSE_LEADERS = /\b(paguei|pagamento|pago|paga|debitou|debito|comprei|compra|gastei|gasto|fatura|boleto|saida|sai|transferi)\b/

  const startsIncome = INCOME_LEADERS.test(head)
  const startsExpense = EXPENSE_LEADERS.test(head)

  // AI's current decision
  const aiSaidIncome = aiResult.type === 'income' || aiResult.action === 'register_income'
  const aiSaidExpense = aiResult.type === 'expense' || (aiResult.action === 'register' && aiResult.type !== 'income') || aiResult.action === 'register_multiple'

  // Case 1: leading word screams income but AI said expense → flip
  if (startsIncome && aiSaidExpense && !startsExpense) {
    aiResult.type = 'income'
    if (aiResult.action === 'register' || aiResult.action === 'register_multiple') {
      // Soft flip — downstream code uses aiResult.type to route to receivables
    }
    aiResult._sanity_flipped = 'expense_to_income'
    return { flipped: true, reason: `Leading word in "${head}" indicates INCOME but AI said expense` }
  }

  // Case 2: leading word screams expense but AI said income → flip
  if (startsExpense && aiSaidIncome && !startsIncome) {
    aiResult.type = 'expense'
    if (aiResult.action === 'register_income') aiResult.action = 'register'
    aiResult._sanity_flipped = 'income_to_expense'
    return { flipped: true, reason: `Leading word in "${head}" indicates EXPENSE but AI said income` }
  }

  return { flipped: false, reason: null }
}

// Dynamic category maps — populated per-request from DB
interface CategoryMaps {
  validCategories: Set<string>;
  labelToKey: Record<string, string>;
  displayLabels: Record<string, string>;
  validSubcategories: Record<string, string[]>;
  /** slug → tipo from DB ('pagar' | 'receber' | 'ambos'). Source of truth for income/expense split. */
  categoryTypes: Record<string, string>;
}

async function loadCategoryMaps(supabase: any, orgId: string): Promise<CategoryMaps> {
  try {
    const [catsRes, subsRes] = await Promise.all([
      supabase.rpc('get_categories_for_org', { p_org_id: orgId }),
      supabase.rpc('get_subcategories_for_org', { p_org_id: orgId }),
    ])
    const cats = catsRes.data || []
    const subs = subsRes.data || []

    const validCategories = new Set<string>()
    const labelToKey: Record<string, string> = { ...FALLBACK_LABEL_TO_KEY }
    const displayLabels: Record<string, string> = {}
    const categoryTypes: Record<string, string> = {}
    
    for (const c of cats) {
      const slug = c.slug || c.nome.toLowerCase()
      validCategories.add(slug)
      displayLabels[slug] = c.nome
      categoryTypes[slug] = c.tipo || 'ambos'
      // Map display name and accent-stripped version to slug
      labelToKey[c.nome.toLowerCase()] = slug
      labelToKey[stripAccents(c.nome.toLowerCase())] = slug
    }

    const validSubcategories: Record<string, string[]> = {}
    for (const s of subs) {
      const cat = s.categoria
      if (!validSubcategories[cat]) validSubcategories[cat] = []
      validSubcategories[cat].push(s.nome)
    }

    return { validCategories, labelToKey, displayLabels, validSubcategories, categoryTypes }
  } catch (e) {
    console.warn('⚠️ Failed to load category maps from DB, using fallbacks:', e)
    return {
      validCategories: FALLBACK_VALID_CATEGORIES,
      labelToKey: FALLBACK_LABEL_TO_KEY,
      displayLabels: FALLBACK_DISPLAY_LABELS,
      validSubcategories: FALLBACK_SUBCATEGORIES,
      categoryTypes: FALLBACK_CATEGORY_TYPES,
    }
  }
}

// Module-level category maps — populated once per request via initCategoryMaps()
let _categoryMaps: CategoryMaps = {
  validCategories: FALLBACK_VALID_CATEGORIES,
  labelToKey: FALLBACK_LABEL_TO_KEY,
  displayLabels: FALLBACK_DISPLAY_LABELS,
  validSubcategories: FALLBACK_SUBCATEGORIES,
  categoryTypes: FALLBACK_CATEGORY_TYPES,
}

async function initCategoryMaps(supabase: any, orgId: string): Promise<void> {
  _categoryMaps = await loadCategoryMaps(supabase, orgId)
  _runtimeDisplayLabels = _categoryMaps.displayLabels
}

let _runtimeDisplayLabels: Record<string, string> = FALLBACK_DISPLAY_LABELS

function displayCategory(slug: string | null | undefined): string {
  if (!slug) return 'Outros'
  if (_runtimeDisplayLabels[slug]) return _runtimeDisplayLabels[slug]
  return slug
}

function displaySubcategoryLabel(value: string | null | undefined): string {
  if (!value) return 'sem subcategoria'
  const raw = String(value).trim()
  if (!raw) return 'sem subcategoria'
  const normalized = raw.toLowerCase().replace(/[-_]+/g, ' ')
  if (/^sem categoria especifica$/.test(stripAccents(normalized)) || normalized === 'geral') {
    return 'Geral'
  }
  return normalized
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function normalizeCategory(cat: string | null | undefined, orgCustomCategories: string[] = []): string {
  cat = sanitizeFieldValue(cat) || null
  if (!cat) return 'outros'
  const lower = cat.toLowerCase().trim()
  if (_categoryMaps.validCategories.has(lower)) return lower
  const mapped = _categoryMaps.labelToKey[lower]
  if (mapped) return mapped
  const stripped = stripAccents(lower)
  for (const [key, val] of Object.entries(_categoryMaps.labelToKey)) {
    if (stripAccents(key) === stripped) return val
  }
  const custom = orgCustomCategories.find(c => stripAccents(c.toLowerCase()) === stripped)
  if (custom) return custom
  for (const [parentCat, subs] of Object.entries(_categoryMaps.validSubcategories)) {
    const subMatch = subs.find(s => stripAccents(s.toLowerCase()) === stripped)
    if (subMatch) {
      console.log(`📂 normalizeCategory: "${cat}" is a subcategory of "${parentCat}", using parent category`)
      return parentCat
    }
  }
  if (orgCustomCategories.length > 0) {
    console.log(`⚠️ normalizeCategory: "${cat}" not found. Custom categories available: [${orgCustomCategories.join(', ')}]. Falling back to "outros"`)
  } else {
    console.log(`⚠️ normalizeCategory: "${cat}" is not a valid category, falling back to "outros"`)
  }
  return 'outros'
}

// ─── Subcategory validation ────────────────────────────────────────────────────

function normalizeSubcategory(
  sub: string | null | undefined,
  category: string,
  orgCustomSubs: Array<{categoria: string, nome: string}> = []
): string | null {
  if (!sub) return null
  const subLower = sub.toLowerCase().trim()
  const subStripped = stripAccents(subLower)
  const subCatalog = normalizeCatalogText(sub)
  const subSlug = normalizeSlugText(sub)
  const fixed = _categoryMaps.validSubcategories[category] || []
  const fixedMatch = fixed.find(f => f.toLowerCase() === subLower)
  if (fixedMatch) return fixedMatch
  const fixedFuzzy = fixed.find(f => stripAccents(f.toLowerCase()) === subStripped || normalizeCatalogText(f) === subCatalog || normalizeSlugText(f) === subSlug)
  if (fixedFuzzy) return fixedFuzzy
  const customMatch = orgCustomSubs.find(
    s => stripAccents(s.categoria.toLowerCase()) === stripAccents(category.toLowerCase()) && (stripAccents(s.nome.toLowerCase()) === subStripped || normalizeCatalogText(s.nome) === subCatalog || normalizeSlugText(s.nome) === subSlug)
  )
  if (customMatch) return customMatch.nome
  console.log(`⚠️ normalizeSubcategory: "${sub}" not valid for category "${category}", removing`)
  return null
}

function describeReviewReason(reason: BatchDraft['review_reason'] | null | undefined, itemCount: number): string {
  if (reason === 'batch_size') return `Abri revisão por volume: identifiquei ${itemCount} lançamentos.`
  if (reason === 'edit_intent') return 'Abri revisão porque entendi um pedido de ajuste/edição.'
  if (reason === 'missing_mapping') return 'Abri revisão porque a classificação ainda precisa de confirmação.'
  if (reason === 'low_confidence') return 'Abri revisão porque ainda há pontos com baixa confiança.'
  if (reason === 'mixed_risk') return 'Abri revisão porque encontrei detalhes que precisam de conferência.'
  if (reason === 'ambiguity') return 'Abri revisão porque a descrição veio ambígua.'
  return 'Abri revisão porque ainda não estamos 100% alinhados sobre esse lote.'
}

function formatReviewExpiryText(expiresAt: string | null | undefined): string | null {
  if (!expiresAt) return null
  return `Expira hoje às ${new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(new Date(expiresAt))}`
}

async function normalizeBatchItemForOrg(args: {
  supabase: any
  organizationId: string
  item: any
  orgCats?: OrgCategoriesPayload | null
}) {
  const orgCats = args.orgCats ?? await getOrgCategories(args.supabase, args.organizationId)
  const normalized = normalizeToOrgSlug(
    args.item.category ?? null,
    args.item.subcategory ?? null,
    orgCats,
    args.item.type === 'income' ? 'income' : 'expense',
  )

  return {
    ...args.item,
    category: normalized.categoria ?? args.item.category ?? null,
    subcategory: normalized.subcategoria ?? null,
    category_display_name: normalized.categoryDisplayName ?? args.item.category_display_name ?? args.item.category ?? null,
    subcategory_display_name: normalized.subcategoryDisplayName ?? args.item.subcategory_display_name ?? args.item.subcategory ?? null,
    category_needs_review: !normalized.categoryMatched,
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message)
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer)
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('')
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary)
}

// ─── Retry with exponential backoff for AI gateway calls ───────────────────────

async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 3): Promise<Response> {
  for (let i = 0; i < maxRetries; i++) {
    const resp = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) })
    if (resp.status !== 429) return resp
    const delay = Math.pow(2, i) * 1000 // 1s, 2s, 4s
    console.log(`⏳ AI gateway 429, retry ${i + 1}/${maxRetries} after ${delay}ms`)
    await new Promise(r => setTimeout(r, delay))
  }
  return fetch(url, { ...options, signal: AbortSignal.timeout(30000) }) // last attempt
}

// ─── Extract message info from Evolution API payload ───────────────────────────

interface MessageInfo {
  type: 'text' | 'image' | 'audio' | 'document' | 'unsupported'
  text?: string
  mediaUrl?: string
  /** Mimetype do documento (PDF ingest). */
  mediaMime?: string
  /** Nome do arquivo do documento (PDF ingest). */
  fileName?: string
  /** Metadados do PDF ingerido (telemetria). Interpretação é do modelo. */
  pdfMeta?: {
    fileName: string
    kind: 'bill' | 'card_invoice' | 'receipt' | 'unknown'
    pages: number | null
    chars: number
  }

  senderName?: string
  phone?: string
  rawMessage?: any
  messageKey?: any
  instance?: string
  fromMe?: boolean
  isGroup?: boolean
  unsupportedReason?: string
  /** Subtipo do unsupported, ex.: 'document_pdf'. Reservado pra PR de PDF real. */
  unsupportedSubkind?: string
  /** Texto da mensagem citada (extendedTextMessage.contextInfo.quotedMessage). */
  quotedText?: string | null
  /** stanzaId da mensagem citada (âncora pra outbound do bot). */
  quotedStanzaId?: string | null
  /** true se a mensagem citada foi enviada pelo próprio bot. */
  quotedFromMe?: boolean
  /**
   * `key.id` da mensagem ORIGINAL quando este payload é uma EDIÇÃO de mensagem
   * do WhatsApp (protocolMessage / MESSAGE_EDIT). Âncora pra aplicar a correção
   * no lançamento já gravado (`source_message_id`).
   */
  editedMessageId?: string | null
}

/** Extrai contexto de mensagem citada de qualquer payload Evolution/Baileys. */
function extractQuotedContext(messageData: any, key: any, envelopeContextInfo: any = null): {
  text: string | null
  stanzaId: string | null
  fromMe: boolean
} {
  const ctxInfo = messageData?.extendedTextMessage?.contextInfo
    || messageData?.imageMessage?.contextInfo
    || messageData?.documentMessage?.contextInfo
    || messageData?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo
    || messageData?.audioMessage?.contextInfo
    || messageData?.contextInfo
    || (envelopeContextInfo?.stanzaId ? envelopeContextInfo : null)
    || null
  if (!ctxInfo) return { text: null, stanzaId: null, fromMe: false }
  const quoted = ctxInfo.quotedMessage || null
  const quotedText = quoted?.conversation
    || quoted?.extendedTextMessage?.text
    || quoted?.imageMessage?.caption
    || quoted?.documentMessage?.caption
    || null
  const stanzaId = ctxInfo.stanzaId || null
  // No Baileys, mensagem citada do próprio bot tem participant ausente OU igual ao remoteJid próprio.
  // Heurística simples: se participant igual ao key.fromMe owner, marca fromMe=true.
  const fromMe = !!ctxInfo.participant && !!key?.remoteJid && ctxInfo.participant.split('@')[0] === (key.remoteJid).split('@')[0]
    ? false // participant explícito do outro lado
    : !!ctxInfo.quotedMessageFromMe || !!ctxInfo.fromMe || (ctxInfo.participant == null && !!quoted)
  return { text: quotedText, stanzaId, fromMe }
}

function extractMessageInfo(body: any): MessageInfo {
  // P0 — payload interno do retry-pending-ai-intents.
  // Esse retry não vem no envelope Evolution/Baileys (`data.key.remoteJid`),
  // então o parser antigo devolvia phone='' e o process-whatsapp morria com
  // "Could not extract phone number". Mantém o mesmo contrato de MessageInfo
  // usando os campos achatados do cron.
  if (body?.__ai_retry === true && body?.phone) {
    return {
      type: (body.message_type === 'audio' || body.message_type === 'image') ? body.message_type : 'text',
      text: typeof body.text === 'string' ? body.text : (typeof body.message_text === 'string' ? body.message_text : ''),
      senderName: body.senderName || body.pushName || 'Retry System',
      phone: String(body.phone).replace(/^\+/, ''),
      instance: body.instance || body.instanceName || '',
      fromMe: false,
      isGroup: false,
    }
  }

  const messageType = body.messageType || body.data?.messageType
  const messageData = body.message || body.data?.message || {}
  // `messages.update` não traz `key`: vem achatado como { keyId, remoteJid,
  // fromMe }. Normalizamos para o mesmo contrato de key do upsert — o keyId já
  // aponta a mensagem ORIGINAL (a Evolution remapeia via cache protocol_<id>).
  const flatUpdate = body.data ?? body
  const key = body.key || body.data?.key || (
    flatUpdate?.keyId && flatUpdate?.remoteJid
      ? { id: flatUpdate.keyId, remoteJid: flatUpdate.remoteJid, fromMe: flatUpdate.fromMe === true }
      : {}
  )
  const pushName = body.pushName || body.data?.pushName || ''
  const phone = key.remoteJid?.replace('@s.whatsapp.net', '').replace('@g.us', '') || ''
  const instance = body.instance || body.data?.instance || body.instanceName || body.data?.instanceName || ''
  const fromMe = key.fromMe === true
  const isGroup = (key.remoteJid || '').includes('@g.us')

  // 29/09/2026 (auditoria Daniel): em `conversation` a Evolution entrega a
  // citação em `data.contextInfo`, IRMÃ de `data.message` — lida só dentro de
  // `message`, a citação sumia e a IA perguntava o valor que já existia.
  const quoted = extractQuotedContext(messageData, key, body.data?.contextInfo || body.contextInfo || null)

  // ── EDIÇÃO LACRADA (secretEncryptedMessage) ───────────────────────────────
  // Clientes novos do WhatsApp mandam a edição cifrada. Sem a chave da mensagem
  // original nem a Evolution decifra — não existe texto para a IA ler. Isso é
  // FALHA DE TRANSPORTE observável, nunca conversa: marcamos e saímos.
  if (messageData?.secretEncryptedMessage || messageData?.encReactionMessage) {
    console.warn('[encrypted_edit_unreadable]', JSON.stringify({
      key_id: key?.id ?? null,
      event: body.event || body.data?.event || null,
    }))
    return {
      type: 'unsupported',
      unsupportedReason: 'edicao_cifrada',
      senderName: pushName, phone, instance, fromMe, isGroup,
      quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
    }
  }


  // ── EDIÇÃO DE MENSAGEM (protocolMessage / MESSAGE_EDIT) ───────────────────
  // O WhatsApp não reenvia o texto como mensagem nova: manda um protocolMessage
  // apontando pro key.id da mensagem original. Sem este branch o parser caía no
  // fallback de texto vazio e a Axia respondia "não entendi".
  {
    const proto = messageData?.protocolMessage
      || messageData?.editedMessage?.message?.protocolMessage
      || messageData?.editedMessage?.protocolMessage
      || null
    const editedInner = proto?.editedMessage || null
    if (proto && editedInner) {
      const editedText = editedInner.conversation
        || editedInner.extendedTextMessage?.text
        || editedInner.imageMessage?.caption
        || ''
      const originalId = proto?.key?.id || null
      console.info('[msg_edit_parsed]', JSON.stringify({
        original_message_id: originalId,
        has_text: !!editedText,
        preview: String(editedText).slice(0, 120),
      }))
      // Edição sem texto (usuário apagou o conteúdo, edição de mídia, revoke
      // parcial): NÃO respondemos "mensagem em branco" nem "não entendi" —
      // simplesmente ignoramos o evento. Responder aqui polui o contexto e foi
      // exatamente o que gerou a resposta vazia do caso "Imposto 600" (31/07).
      if (!String(editedText).trim()) {
        console.info('[msg_edit_empty_ignored]', JSON.stringify({
          original_message_id: originalId,
        }))
        return {
          type: 'unsupported',
          unsupportedReason: 'edicao_vazia',
          senderName: pushName, phone, instance, fromMe, isGroup,
          quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
        }
      }
      return {
        type: 'text',
        text: editedText,
        editedMessageId: originalId,
        senderName: pushName, phone, instance, fromMe, isGroup,
        rawMessage: messageData, messageKey: key,
        quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
      }
    }
  }

  // ── EDIÇÃO VIA `messages.update` ──────────────────────────────────────────
  // Contrato único: o evento traz o corpo novo e o keyId JÁ remapeado para a
  // mensagem original. Vira o mesmo `text` + `editedMessageId` do protocolo.
  {
    const evt = String(body.event || body.data?.event || '')
    const isUpdate = evt.toLowerCase() === 'messages.update' || evt.toUpperCase() === 'MESSAGES_UPDATE'
      || evt.toLowerCase() === 'messages.edited' || evt.toUpperCase() === 'MESSAGES_EDITED'
    if (isUpdate) {
      const updatedText = messageData?.conversation
        || messageData?.extendedTextMessage?.text
        || messageData?.editedMessage?.message?.conversation
        || messageData?.editedMessage?.message?.extendedTextMessage?.text
        || ''
      const originalId = key?.id || null
      console.info('[msg_update_parsed]', JSON.stringify({
        event: evt,
        original_message_id: originalId,
        has_text: !!String(updatedText).trim(),
      }))
      if (!String(updatedText).trim()) {
        return {
          type: 'unsupported',
          unsupportedReason: 'edicao_vazia',
          senderName: pushName, phone, instance, fromMe, isGroup,
          quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
        }
      }
      return {
        type: 'text',
        text: String(updatedText),
        editedMessageId: originalId,
        senderName: pushName, phone, instance, fromMe, isGroup,
        rawMessage: messageData, messageKey: key,
        quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
      }
    }
  }



  // PDF: ingestão real (conta/boleto/fatura) — vira UM lançamento pelo total.
  if (messageType === 'documentMessage' || messageType === 'documentWithCaptionMessage') {
    const docMsg = messageData.documentMessage
      || messageData.documentWithCaptionMessage?.message?.documentMessage
      || messageData
    const mimetype = String(docMsg?.mimetype || '').toLowerCase()
    const filename = String(docMsg?.fileName || docMsg?.title || '')
    const isPdf = mimetype.includes('pdf') || filename.toLowerCase().endsWith('.pdf')
    if (isPdf) {
      return {
        type: 'document',
        mediaUrl: docMsg?.url || docMsg?.directPath,
        mediaMime: 'application/pdf',
        fileName: filename || 'documento.pdf',
        senderName: pushName, phone, text: docMsg?.caption || undefined,
        rawMessage: messageData, messageKey: key, instance, fromMe, isGroup,
        quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
      }
    }
    return {
      type: 'unsupported',
      unsupportedReason: 'documento',
      senderName: pushName, phone, instance, fromMe, isGroup,
      quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
    }
  }

  // Detect unsupported message types
  const unsupportedTypes = ['stickerMessage', 'reactionMessage', 'contactMessage', 'contactsArrayMessage', 'locationMessage', 'liveLocationMessage', 'videoMessage']
  if (unsupportedTypes.includes(messageType)) {
    const friendlyNames: Record<string, string> = {
      stickerMessage: 'figurinha', reactionMessage: 'reação', contactMessage: 'contato',
      contactsArrayMessage: 'contatos', locationMessage: 'localização', liveLocationMessage: 'localização',
      videoMessage: 'vídeo',
    }
    return {
      type: 'unsupported',
      unsupportedReason: friendlyNames[messageType] || messageType,
      senderName: pushName, phone, instance, fromMe, isGroup,
      quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
    }
  }


  if (messageType === 'imageMessage') {
    const imgMsg = messageData.imageMessage || messageData
    return {
      type: 'image', mediaUrl: imgMsg.url || imgMsg.directPath,
      senderName: pushName, phone, text: imgMsg.caption || undefined,
      rawMessage: messageData, messageKey: key, instance, fromMe, isGroup,
      quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
    }
  }

  if (messageType === 'audioMessage') {
    const audioMsg = messageData.audioMessage || messageData
    return {
      type: 'audio', mediaUrl: audioMsg.url || audioMsg.directPath,
      senderName: pushName, phone,
      rawMessage: messageData, messageKey: key, instance, fromMe, isGroup,
      quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
    }
  }

  const text = messageData.conversation || messageData.extendedTextMessage?.text || messageData.text || (typeof messageData === 'string' ? messageData : '')
  return {
    type: 'text', text, senderName: pushName, phone, instance, fromMe, isGroup,
    quotedText: quoted.text, quotedStanzaId: quoted.stanzaId, quotedFromMe: quoted.fromMe,
  }
}

// ─── Download media via Evolution API (preferred) ──────────────────────────────

// ─── Download media direct (fallback) ──────────────────────────────────────────

function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'image/webp'
  return null
}

async function downloadMediaDirect(mediaUrl: string, mediaType: 'image' | 'audio'): Promise<string> {
  console.log(`Downloading ${mediaType} direct from: ${mediaUrl.substring(0, 80)}...`)
  const response = await fetch(mediaUrl, { signal: AbortSignal.timeout(10000) }) // 10s timeout
  if (!response.ok) throw new Error(`Failed to download media: ${response.status}`)

  // Size guard: reject files > 10MB
  const contentLength = parseInt(response.headers.get('content-length') || '0')
  if (contentLength > 10 * 1024 * 1024) throw new Error('Media too large (>10MB)')

  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > 10 * 1024 * 1024) throw new Error('Media too large (>10MB)')

  if (mediaType === 'image') {
    const detectedMime = detectImageMime(bytes)
    if (!detectedMime) {
      const header = Array.from(bytes.slice(0, 16)).map(b => b.toString(16).padStart(2, '0')).join(' ')
      console.warn(`⚠️ Downloaded content is NOT a valid image. First bytes: ${header}`)
      throw new Error('INVALID_IMAGE: Downloaded content is not a valid image file')
    }
    const base64 = uint8ArrayToBase64(bytes)
    console.log(`Media downloaded: ${bytes.length} bytes, detected type: ${detectedMime}`)
    return `data:${detectedMime};base64,${base64}`
  }

  const base64 = uint8ArrayToBase64(bytes)
  const mimeType = 'audio/ogg'
  console.log(`Media downloaded: ${bytes.length} bytes, forced type: ${mimeType}`)
  return `data:${mimeType};base64,${base64}`
}

// ─── Combined media download: Evolution API first, then direct fallback ────────

/** Conta pausada: mídia crua vai à decisão única; falha de download nunca derruba o turno. */
async function blockedMediaDataUri(msgInfo: MessageInfo): Promise<string | null> {
  if (msgInfo.type !== 'audio' && msgInfo.type !== 'image') return null
  try { return await downloadMedia(msgInfo) } catch (err) {
    console.warn(`⚠️ blocked media download failed: ${err instanceof Error ? err.message : err}`)
    return null
  }
}

async function downloadMedia(msgInfo: MessageInfo): Promise<string | null> {
  if (msgInfo.messageKey && msgInfo.instance) {
    const evolutionResult = await downloadMediaViaEvolutionAPI(msgInfo.messageKey, msgInfo.instance)
    if (evolutionResult) return evolutionResult
  }

  if (msgInfo.mediaUrl) {
    try {
      return await downloadMediaDirect(msgInfo.mediaUrl, msgInfo.type as 'image' | 'audio')
    } catch (err) {
      console.warn(`⚠️ Direct media download also failed: ${err instanceof Error ? err.message : err}`)
    }
  }

  return null
}

// ─── Presença ("digitando…") via Evolution API ────────────────────────────────
//
// TRANSPORTE, não decisão: não interpreta nada, não altera o turno e nunca lança.
// Kill switch: AXIA_TYPING_PRESENCE=off desliga tudo.
//
// Compatibilidade de versão: a Evolution v1 lê `options.{presence,delay}` e a v2
// lê `presence`/`delay` no nível de cima. Mandamos os DOIS no mesmo corpo — cada
// versão lê o que entende e ignora o resto. Uma requisição só.

type PresenceState = 'composing' | 'paused' | 'available'

async function sendPresenceState(instance: string, remoteJid: string, presence: PresenceState) {
  if (!flagEnabled('AXIA_TYPING_PRESENCE')) return

  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!evolutionUrl || !evolutionKey || !instance) return

  const baseUrl = new URL(evolutionUrl).origin
  const delay = presence === 'composing' ? 10000 : 0

  // A Evolution costuma responder devagar sob carga: 5s cortava a presença
  // ("Signal timed out" em série, 19/08/2026) e o usuário ficava sem o
  // "digitando…". Timeout maior + UMA retentativa silenciosa.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/chat/sendPresence/${instance}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': evolutionKey,
        },
        body: JSON.stringify({
          number: remoteJid.replace('@s.whatsapp.net', ''),
          presence,            // Evolution v2
          delay,               // Evolution v2
          options: { presence, delay }, // Evolution v1
        }),
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) {
        console.warn('[presence_rejected]', JSON.stringify({ presence, status: res.status, attempt }))
        return
      }
      console.log(`⌨️ presence=${presence} sent`)
      return
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (attempt === 2) {
        console.warn('⚠️ Failed to send presence:', msg)
        return
      }
      console.warn('[presence_retry]', JSON.stringify({ presence, error: msg }))
    }
  }
}


async function sendTypingIndicator(instance: string, remoteJid: string) {
  await sendPresenceState(instance, remoteJid, 'composing')
}

// ─── Typing keepalive — resend indicator periodically ─────────────────────────
//
// `stop()` além de parar o reenvio manda `paused`: sem isso o "digitando" fica
// no ar até o WhatsApp expirar sozinho, mesmo com a resposta já entregue.

function startTypingKeepalive(instance: string, remoteJid: string) {
  const interval = setInterval(() => {
    sendTypingIndicator(instance, remoteJid)
  }, 5000)

  let stopped = false
  return {
    stop: () => {
      if (stopped) return
      stopped = true
      clearInterval(interval)
      void sendPresenceState(instance, remoteJid, 'paused')
    },
  }
}


// ─── Send actual text message via Evolution API ───────────────────────────────

// ─── B. DB-based send dedup (replaces useless in-memory Map in serverless) ───
let _sendDedupSupabase: any = null
function getSendDedupClient() {
  if (!_sendDedupSupabase) {
    _sendDedupSupabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  }
  return _sendDedupSupabase
}

// Track recently sent messages in-memory per request to avoid re-sending
const _recentSends = new Map<string, number>() // key: phone+snippet → timestamp
/** Conteúdos que já receberam a continuação anti-silêncio (uma vez por janela). */
const _dedupNudged = new Set<string>()

/**
 * Fase 3a — elo da resposta.
 *
 * A Evolution devolve o `key.id` da mensagem que a Axia acabou de enviar. Esse
 * id é o MESMO que volta em `quoted_stanza_id` quando o usuário responde
 * citando o recibo. Guardamos aqui (memória do worker, 10min) indexado por
 * telefone + hash do texto para que `saveConversation` grave o id na linha
 * `assistant` sem precisar atravessar dezenas de callsites.
 *
 * Nada passa a se comportar diferente por causa disso: é só dado novo.
 */
const _outboundMessageIds = new Map<string, { id: string; at: number }>()
const OUTBOUND_ID_TTL_MS = 10 * 60_000

function _rememberOutboundId(key: string, id: string) {
  const now = Date.now()
  for (const [k, v] of _outboundMessageIds) {
    if (now - v.at > OUTBOUND_ID_TTL_MS) _outboundMessageIds.delete(k)
  }
  _outboundMessageIds.set(key, { id, at: now })
}

function _takeOutboundId(key: string): string | null {
  const hit = _outboundMessageIds.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > OUTBOUND_ID_TTL_MS) {
    _outboundMessageIds.delete(key)
    return null
  }
  return hit.id
}

/**
 * Frente final (Fix 46) — Idempotência REAL de outbound por (phone, kind, message_id_inbound).
 *
 * Diferente do `_recentSends` (que dedupa por texto curto e expira em 60s),
 * este Map garante que dentro do MESMO job (mesmo message_id de entrada) a Axia
 * só dispare 1 outbound por `kind`. Resolve a causa raiz do "está disparando
 * repetido" sem trocar o contrato success/false do queue-worker.
 *
 * Kinds previstos:
 *  - interim_typing       → "estou analisando…" do createInterimTimer
 *  - interim_followup     → "ainda processando…" do followUpTimer (60s)
 *  - batch_ack            → ack pré-commit de batches grandes
 *  - resilience_wait      → copyWaitInitial / copyWait429
 *  - resilience_simplified→ copySimplifiedMode / copySimplifiedRegister
 *  - final_receipt        → recibo final do registro/operação
 *  - final_error          → erro final acolhedor pro user
 *
 * Regras de exclusividade:
 *  - Se `final_receipt` foi enviado, bloqueia `final_error` subsequente.
 *  - `interim_typing` é mutuamente exclusivo com `resilience_wait` (uma das duas).
 *  - Mesmo `kind` 2x dentro do mesmo `messageId` → no-op silencioso.
 *
 * TTL 5min cobre o tempo máximo de processamento + reprocessing por crash.
 */
type OutboundKind =
  | 'interim_typing'
  | 'interim_followup'
  | 'interim_followup_s1'
  | 'interim_followup_s2'
  | 'interim_followup_s3'
  | 'interim_followup_s4'
  | 'batch_ack'
  | 'resilience_wait'
  | 'resilience_simplified'
  | 'final_receipt'
  | 'final_error'

const _outboundLedger = new Map<string, { kind: OutboundKind; sentAt: number }>()
const OUTBOUND_LEDGER_TTL_MS = 5 * 60_000

function _outboundKey(phone: string, messageId: string, kind: OutboundKind): string {
  return `${phone.replace('@s.whatsapp.net', '')}::${messageId}::${kind}`
}

function _outboundCleanup() {
  const now = Date.now()
  for (const [k, v] of _outboundLedger.entries()) {
    if (now - v.sentAt > OUTBOUND_LEDGER_TTL_MS) _outboundLedger.delete(k)
  }
}

function _outboundExclusivityBlocked(
  phone: string,
  messageId: string,
  kind: OutboundKind,
): { blocked: boolean; reason?: string } {
  const cleanPhone = phone.replace('@s.whatsapp.net', '')
  const prefix = `${cleanPhone}::${messageId}::`
  const sentKinds = new Set<OutboundKind>()
  for (const [k, v] of _outboundLedger.entries()) {
    if (k.startsWith(prefix)) sentKinds.add(v.kind)
  }

  // Regra: final_error não passa se final_receipt já foi
  if (kind === 'final_error' && sentKinds.has('final_receipt')) {
    return { blocked: true, reason: 'final_receipt_already_sent' }
  }
  // Regra: final_receipt não passa se já mandou final_error (raro — mas defensivo)
  if (kind === 'final_receipt' && sentKinds.has('final_error')) {
    return { blocked: true, reason: 'final_error_already_sent' }
  }
  // Regra: interim e resilience_wait são mutuamente exclusivos
  if (kind === 'interim_typing' && sentKinds.has('resilience_wait')) {
    return { blocked: true, reason: 'resilience_wait_already_sent' }
  }
  if (kind === 'resilience_wait' && sentKinds.has('interim_typing')) {
    return { blocked: true, reason: 'interim_typing_already_sent' }
  }
  return { blocked: false }
}

/**
 * Wrapper idempotente em torno de `sendTextMessage`. Se `messageId` ausente,
 * cai pro `sendTextMessage` direto (mantém o dedup por texto existente).
 *
 * Retorna `{ ok, skipped?, reason? }`:
 *  - `skipped: true` quando o envio foi suprimido por idempotência/exclusividade
 *  - `ok: false` quando o envio falhou de verdade no Evolution
 */
/**
 * PR-5 Fix #1 — Interrupt detection gate (Camada D do plano "Usuário Afobado").
 *
 * Antes de enviar um recibo final, conferir se o mesmo telefone tem job mais
 * NOVO `pending`/`processing` em `message_queue` (typicamente a próxima rajada
 * do usuário ansioso). Se sim, suprime o recibo desse turno: o próximo turno
 * vai responder consolidado e o usuário não recebe N recibos enfileirados
 * de mensagens que ele já "ultrapassou".
 *
 * Kill switch: `AXIA_INTERRUPT_GATE=1` ativa. Default OFF — comportamento
 * idêntico ao atual quando desligado.
 *
 * Só atua em `final_receipt` (recibos de sucesso). NUNCA suprime `final_error`,
 * `interim_typing` ou outros tipos — mensagens de erro/processamento sempre
 * vão pro usuário.
 */
async function _interruptGateBlocks(args: {
  phone: string
  messageId: string
  kind: OutboundKind
}): Promise<{ blocked: boolean; reason?: string; newer_count?: number }> {
  if (!flagEnabled('AXIA_INTERRUPT_GATE')) return { blocked: false }
  if (args.kind !== 'final_receipt') return { blocked: false }
  if (!args.phone || !args.messageId) return { blocked: false }
  try {
    const windowMs = flagNumber('AXIA_INTERRUPT_GATE_WINDOW_MS')
    const sinceIso = new Date(Date.now() - windowMs).toISOString()
    const client = getSendDedupClient()
    const { data, error } = await client
      .from('message_queue')
      .select('id, message_id, created_at, status')
      .eq('phone', args.phone)
      .in('status', ['pending', 'processing'])
      .neq('message_id', args.messageId)
      .gte('created_at', sinceIso)
      .limit(3)
    if (error) return { blocked: false }
    const newer = (data || []).filter((r: any) => r.message_id && r.message_id !== args.messageId)
    if (newer.length > 0) {
      return { blocked: true, reason: 'newer_inbound_pending', newer_count: newer.length }
    }
    return { blocked: false }
  } catch {
    return { blocked: false }
  }
}

async function sendOnceOutbound(args: {
  instance: string
  phone: string
  text: string
  kind: OutboundKind
  messageId?: string | null
}): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
  _outboundCleanup()

  // Sem messageId não dá pra ter idempotência forte — cai pro send normal
  if (!args.messageId) {
    const ok = await sendTextMessage(args.instance, args.phone, args.text)
    return { ok }
  }

  const key = _outboundKey(args.phone, args.messageId, args.kind)
  const existing = _outboundLedger.get(key)
  if (existing) {
    console.log('[outbound_dedup_skipped]', JSON.stringify({
      message_id: args.messageId,
      kind: args.kind,
      reason: 'same_kind_already_sent',
      sent_ago_ms: Date.now() - existing.sentAt,
    }))
    return { ok: true, skipped: true, reason: 'same_kind_already_sent' }
  }

  const exclusivity = _outboundExclusivityBlocked(args.phone, args.messageId, args.kind)
  if (exclusivity.blocked) {
    console.log('[outbound_dedup_skipped]', JSON.stringify({
      message_id: args.messageId,
      kind: args.kind,
      reason: exclusivity.reason,
    }))
    return { ok: true, skipped: true, reason: exclusivity.reason }
  }

  // PR-5 Fix #1 — Interrupt gate: usuário afobado já mandou próxima rajada.
  const interrupt = await _interruptGateBlocks({
    phone: args.phone,
    messageId: args.messageId,
    kind: args.kind,
  })
  if (interrupt.blocked) {
    console.log('[outbound_interrupt_suppressed]', JSON.stringify({
      message_id: args.messageId,
      kind: args.kind,
      reason: interrupt.reason,
      newer_inbound_count: interrupt.newer_count,
    }))
    // Marca no ledger pra não tentar reenviar dentro do mesmo turno.
    _outboundLedger.set(key, { kind: args.kind, sentAt: Date.now() })
    return { ok: true, skipped: true, reason: 'interrupt_gate' }
  }

  const ok = await sendTextMessage(args.instance, args.phone, args.text)
  if (ok) {
    _outboundLedger.set(key, { kind: args.kind, sentAt: Date.now() })
  }
  return { ok }
}


function buildProcessingResponse(args: {
  action: string
  reply_message: string | null
  trace_id?: string | null
  transaction_id?: string | null
  pipeline?: 'v2' | 'v3' | 'unified' | null
  stage?: string | null
  delivery: {
    delivered: boolean
    usedFallback: boolean
    failureReason?: string
    skipped?: boolean
  }
  processing_success?: boolean
}) {
  const deliveryState = args.delivery.delivered
    ? 'delivered'
    : args.delivery.skipped
    ? 'suppressed'
    : 'deferred'

  return {
    success: args.processing_success !== false,
    processing_success: args.processing_success !== false,
    delivery_success: args.delivery.delivered,
    delivery_state: deliveryState,
    delivery_deferred: !args.delivery.delivered && !args.delivery.skipped,
    delivery_reason: args.delivery.delivered ? null : (args.delivery.failureReason ?? 'delivery_failed'),
    fallback_sent: args.delivery.usedFallback,
    skipped_by_lock: !!args.delivery.skipped,
    action: args.action,
    pipeline: args.pipeline ?? undefined,
    stage: args.stage ?? undefined,
    trace_id: args.trace_id ?? null,
    reply_message: args.reply_message,
    // I.67: a fila decide a reação (✅ ou só tirar o ⏳) por este campo.
    turn_outcome: turnOutcomeFromReply(args.reply_message),
    transaction_id: args.transaction_id ?? null,
  }
}

// ─── Fix 46 Frente 2/3: Resilience dedup + AI failure callback ────────────────

/**
 * Cooldown em memória de 90s por telefone para mensagens de resiliência.
 * Persistência cross-invocation não é necessária — cold starts são raros e a
 * janela é curta. Trade-off aceito: em cold start o usuário pode receber 1
 * "anotando aqui" extra (custo baixo, evita migração de schema).
 */
const _resilienceLastSent = new Map<string, { state: string; at: number }>()

function _resilienceCleanup() {
  const now = Date.now()
  for (const [k, v] of _resilienceLastSent.entries()) {
    if (now - v.at > RESILIENCE_DEDUP_WINDOW_MS * 2) _resilienceLastSent.delete(k)
  }
}

/**
 * Wrapper de envio de mensagens de resiliência com:
 *  - Janela de 90s por (phone, state) — evita disparar 2x "anotando aqui" seguidos
 *  - Tag RESILIENCE_OUTBOUND_TAG no log (telemetria — Fix 44 quota bypass: caller
 *    NÃO deve invocar consumeFreeChat para essas mensagens)
 *  - Idempotência por messageId+kind via sendOnceOutbound
 */
async function sendOnceWithResilienceDedup(args: {
  instance: string
  phone: string
  text: string
  state: 'wait_initial' | 'wait_429' | 'simplified_mode' | 'simplified_register' | 'credits_exhausted'
  kind: 'resilience_wait' | 'resilience_simplified'
  messageId?: string | null
}): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
  try {
    _resilienceCleanup()
    const cleanPhone = args.phone.replace('@s.whatsapp.net', '')
    const dedupKey = `${cleanPhone}::${args.state}`

    const last = _resilienceLastSent.get(dedupKey)
    if (last && Date.now() - last.at < RESILIENCE_DEDUP_WINDOW_MS) {
      console.log('[resilience_dedup_skipped]', JSON.stringify({
        phone: cleanPhone,
        state: args.state,
        ago_ms: Date.now() - last.at,
        tag: RESILIENCE_OUTBOUND_TAG,
      }))
      return { ok: true, skipped: true, reason: 'resilience_dedup_window' }
    }

    const result = await sendOnceOutbound({
      instance: args.instance,
      phone: args.phone,
      text: args.text,
      kind: args.kind,
      messageId: args.messageId ?? null,
    })

    if (result.ok && !result.skipped) {
      _resilienceLastSent.set(dedupKey, { state: args.state, at: Date.now() })
      console.log('[resilience_outbound_sent]', JSON.stringify({
        phone: cleanPhone,
        state: args.state,
        kind: args.kind,
        tag: RESILIENCE_OUTBOUND_TAG,
        quota_bypass: true,
      }))
    }
    return result
  } catch (err) {
    console.warn('[resilience_dedup_error]', (err as Error).message)
    return { ok: false, reason: 'resilience_dedup_threw' }
  }
}

/**
 * Constrói o callback `on_ai_failure` que o orchestrator passa pra runPipelineV2.
 * Nunca lança (fire-and-forget). Decide qual copy mandar com base em stage + http_status:
 *   - stage='primary' + 429   → wait_429
 *   - stage='primary' + 402   → credits_exhausted (com link de reativação)
 *   - stage='primary' + outros → wait_initial ("anotando aqui...")
 *   - stage='retry'           → simplified_mode (vamos cair em fallback acolhedor)
 *   - stage='secondary'       → no-op (orchestrator já decide o que fazer no resultado final)
 */
function buildAiFailureCallback(args: {
  instance: string
  phone: string
  messageId?: string | null
}): (info: { stage: 'primary' | 'retry' | 'secondary'; error?: string | null; http_status?: number | null }) => void {
  return (info) => {
    // Fire-and-forget: encapsula tudo em try/catch e não retorna promise
    ;(async () => {
      try {
        const classification = classifyAiFailure({
          error: info.error ?? null,
          httpStatus: info.http_status ?? null,
        })
        console.log('[ai_failure_callback]', JSON.stringify({
          stage: info.stage,
          http_status: info.http_status ?? null,
          classification,
          error_preview: (info.error ?? '').slice(0, 120),
        }))

        if (info.stage === 'primary') {
          if (info.http_status === 402) {
            await sendOnceWithResilienceDedup({
              instance: args.instance,
              phone: args.phone,
              text: copyCreditsExhausted(`https://${URLS.reactivate}`),
              state: 'credits_exhausted',
              kind: 'resilience_wait',
              messageId: args.messageId ?? null,
            })
            return
          }
          // Fix 56.18 — Zero-Friction: NÃO disparar "anotando aqui..." no fail
          // primário. O retry interno é rápido (~200ms) e o stage='retry' já
          // emite copy clara se cair no offline. Disparar copy aqui só polui a
          // conversa antes do bot conseguir responder. 429 ainda dispara porque
          // representa rate-limit real (precisa avisar o usuário).
          if (info.http_status === 429) {
            await sendOnceWithResilienceDedup({
              instance: args.instance,
              phone: args.phone,
              text: copyWait429(),
              state: 'wait_429',
              kind: 'resilience_wait',
              messageId: args.messageId ?? null,
            })
          } else {
            console.log('[fix56.18] suppressed_wait_initial', JSON.stringify({
              phone: args.phone.replace('@s.whatsapp.net', ''),
              http_status: info.http_status ?? null,
            }))
          }
          return
        }

        if (info.stage === 'retry') {
          // Fix 57.3 — Não disparar mais a copy "Vou seguir do jeito mais seguro..."
          // no estágio retry. Quando a IA está com timeout, ainda existe o stage
          // `secondary` E o `deterministic_fallback`, que geralmente concluem o
          // turno com um recibo completo (parcelamento, cartão, categoria). A
          // mensagem intermediária só poluía a conversa antes do recibo final
          // chegar e dava a falsa sensação de degradação total. Telemetria
          // segue intacta via [ai_retry] / [ai_failure_callback].
          console.log('[fix57.3] suppressed_simplified_mode_on_retry', JSON.stringify({
            phone: args.phone.replace('@s.whatsapp.net', ''),
            http_status: info.http_status ?? null,
          }))
          return
        }
        // stage='secondary': no-op (resultado final do pipeline já é decidido pelo orchestrator)
      } catch (cbErr) {
        console.warn('[ai_failure_callback_threw]', (cbErr as Error).message)
      }
    })()
  }
}

// ─── Evolution API health check ───────────────────────────────────────────────
async function checkEvolutionHealth(instance: string): Promise<boolean> {
  try {
    const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
    const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
    if (!evolutionUrl || !evolutionKey || !instance) return false
    const baseUrl = new URL(evolutionUrl).origin
    const resp = await fetch(`${baseUrl}/instance/connectionState/${instance}`, {
      method: 'GET',
      headers: { 'apikey': evolutionKey },
      signal: AbortSignal.timeout(3000),
    })
    if (!resp.ok) {
      console.error(`🔴 Evolution API health check failed: HTTP ${resp.status}`)
      return false
    }
    const data = await resp.json()
    const state = data?.instance?.state || data?.state || ''
    const isConnected = state === 'open' || state === 'connected'
    if (!isConnected) {
      console.error(`🔴 Evolution API instance ${instance} state: ${state} — NOT connected`)
    }
    return isConnected
  } catch (err) {
    console.error('🔴 Evolution API health check error:', err instanceof Error ? err.message : err)
    return false
  }
}

async function sendTextMessage(instance: string, number: string, text: string): Promise<boolean> {
  const result = await sendTextMessageDetailed(instance, number, text)
  return result.ok
}

/**
 * Versão "detailed" de sendTextMessage — devolve {ok, reason} pra que o caller
 * possa decidir entre retry imediato, fila de re-delivery ou fallback.
 */
async function sendTextMessageDetailed(
  instance: string,
  number: string,
  text: string,
  quote?: OutboundQuote,
  opts?: { skipContentDedup?: boolean },
): Promise<{ ok: boolean; reason?: string }> {
  // 🛡️ DEFESA GLOBAL contra vazamento técnico
  try {
    const sanitized = sanitizeOutgoing(text)
    if (sanitized.blocked) {
      console.warn('🚨 Technical leak BLOCKED in sendTextMessage. Original:', text.slice(0, 200))
    }
    text = sanitized.text
  } catch (_e) { /* noop */ }

  // In-memory dedup — Fix 56.16 endurecido:
  // - hash SHA-256 do texto INTEIRO (não só 80 chars) → não confunde dois recibos
  //   diferentes que começam igual.
  // - janela 90s (anteriormente 60s) → cobre retries do orchestrator/queue.
  const cleanNum = number.replace('@s.whatsapp.net', '')
  // Regra 5 do plano mestre: falha é visível. Aviso de falha honesta NUNCA
  // entra no dedup — repetir "não gravei" na segunda tentativa é informação,
  // não spam (26/08/2026: duas falhas seguidas viraram uma resposta social).
  const dedupExempt = Boolean(opts?.skipContentDedup) || isNonDedupableNotice(text)
  const fullHash = await sha256(text).catch(() => text.slice(0, 200))
  const dedupKey = `${cleanNum}:${fullHash}`
  const lastSent = _recentSends.get(dedupKey)
  if (!dedupExempt && lastSent && Date.now() - lastSent < 90_000) {
    console.log('🔁 Send dedup (sha256, 90s window): skipping duplicate assistant message')
    // Fecha gap de auditoria: mesmo no caminho dedup precisamos marcar
    // evolution.send_text.response — senão evolution_http_status e
    // latency_evolution_send_ms ficam NULL em ai_cost_turns para
    // turnos curtos (ex.: v3_confirm_batch_cancel_done) e o painel
    // /admin/whatsapp reporta null_ratio acima do threshold.
    try {
      const { mark } = await import('../_shared/observability/mark.ts')
      mark(
        { trace_id: (globalThis as any).__currentTraceId ?? null } as any,
        'evolution.send_text.response',
        { latency_ms: 0, http_status: 200, error_kind: 'dedup' },
      )
    } catch { /* noop */ }
    return { ok: true, reason: 'dedup' }
  }

  // Fix order-of-burst — dedup CROSS-INSTANCE via DB.
  // _recentSends é Map em memória do worker. Quando dois turnos rodam em
  // workers distintos (cold boot entre eles) e produzem a MESMA resposta
  // (ex.: "Hoje é quarta-feira, 24/06/2026" pra duas mensagens parecidas
  // dentro da janela), o dedup in-memory não cobre. Vimos isso em produção:
  // 14:26:18 e 14:27:01 com texto idêntico, 43s de gap.
  // Estratégia: query whatsapp_conversations(role=assistant, phone, 90s).
  // Custo: 1 SELECT indexado (idx_whatsapp_conv_phone_created). ~3-8ms.
  // Higienização de flags: dedup por DB é comportamento fixo.
  try {
    {
      const supabaseUrl = Deno.env.get('SUPABASE_URL')
      const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
      if (supabaseUrl && serviceKey && !dedupExempt) {
        const { createClient: __mkClient } = await import('npm:@supabase/supabase-js@2.95.3')
        const __c = __mkClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })
        const cutoffIso = new Date(Date.now() - 90_000).toISOString()
        const { phoneVariantsForLookup } = await import('../_shared/phoneNormalize.ts')
        const { canonical, legacy } = phoneVariantsForLookup(cleanNum)
        const phoneVariants = Array.from(new Set([cleanNum, canonical, ...legacy].filter(Boolean)))
        // Match por `content` exato — content_hash hoje é populado só em
        // mensagens do usuário (assistant fica NULL), então não dá pra
        // confiar nele. Texto exato + phone + janela 90s é equivalente.
        const { data: dup } = await __c
          .from('whatsapp_conversations')
          .select('id, created_at')
          .in('phone', phoneVariants)
          .eq('role', 'assistant')
          .eq('content', text)
          .gte('created_at', cutoffIso)
          .limit(1)
          .maybeSingle()
        if (dup) {
          const priorAgeMs = Date.now() - new Date(String(dup.created_at ?? '')).getTime()
          console.log('[duplicate_render_blocked]', JSON.stringify({
            phone_tail: cleanNum.slice(-4),
            content_preview: text.slice(0, 60),
            prior_id: dup.id,
            prior_created_at: dup.created_at,
            prior_age_ms: Number.isFinite(priorAgeMs) ? priorAgeMs : null,
            window_ms: 90_000,
          }))
          // Marca in-memory pra próximos sends curtos no mesmo worker.
          _recentSends.set(dedupKey, Date.now())
          try {
            const { mark } = await import('../_shared/observability/mark.ts')
            mark(
              { trace_id: (globalThis as any).__currentTraceId ?? null } as any,
              'evolution.send_text.response',
              { latency_ms: 0, http_status: 200, error_kind: 'dedup_db' },
            )
          } catch { /* noop */ }
          // Dedup é TRANSPORTE: ele impede repetir o mesmo texto, não conduz a
          // conversa. Retry do mesmo turno (segundos) segue silencioso; turno
          // novo que cairia no texto idêntico recebe uma continuação neutra,
          // uma única vez por conteúdo — nunca um roteiro sobre "título,
          // observação, valor ou categoria".
          const isFreshRetry = Number.isFinite(priorAgeMs) && priorAgeMs < 5_000
          if (isFreshRetry || _dedupNudged.has(dedupKey)) {
            return { ok: true, reason: 'dedup_db' }
          }
          _dedupNudged.add(dedupKey)
          setTimeout(() => _dedupNudged.delete(dedupKey), 90_000)
          text = 'Essa resposta eu já tinha te mandado agora há pouco 🙂 Me conta o que você precisa que eu sigo daqui.'
          console.log('[duplicate_render_nudged]', JSON.stringify({ phone_tail: cleanNum.slice(-4) }))
        }
      }
    }
  } catch (e) {
    // Falha silenciosa — dedup é defesa em profundidade, não pode bloquear envio.
    console.warn('[dedup_db_check_failed]', (e as Error)?.message)
  }


  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!evolutionUrl || !evolutionKey || !instance || !number) {
    console.log('⚠️ Cannot send message: missing config')
    return { ok: false, reason: 'missing_config' }
  }

  // Health-check: se Evolution está marcada como down, pula direto sem gastar 5s no timeout.
  const health = await isEvolutionHealthy(instance)
  if (!health.ok) {
    console.warn(`⚠️ Evolution API DOWN (${health.reason}) — skipping direct send`)
    return { ok: false, reason: `evolution_down:${health.reason}` }
  }

  try {
    const baseUrl = new URL(evolutionUrl).origin
    const cleanNumber = number.replace('@s.whatsapp.net', '')
    // Onda Zero — mede latência da chamada à Evolution e expõe via mark()
    // para que o flushTurn capture em ai_cost_turns.latency_evolution_send_ms +
    // evolution_http_status. trace_id é resolvido via globalThis (setado pelo
    // handler do Deno.serve) — falha silenciosa se ausente.
    const __evoT0 = Date.now()
    const __traceId = (globalThis as any).__currentTraceId ?? null
    const { mark: __mark } = await import('../_shared/observability/mark.ts').catch(() => ({ mark: () => {} }))
    const resp = await sendTextWithQuoteFallback(`${baseUrl}/message/sendText/${instance}`,
      { 'Content-Type': 'application/json', apikey: evolutionKey }, cleanNumber, text, quote)
    const __evoLat = Date.now() - __evoT0

    if (!resp.ok) {
      const errText = await resp.text()
      console.warn(`⚠️ Send failed (${resp.status}): ${errText.substring(0, 150)}`)
      __mark({ trace_id: __traceId } as any, 'evolution.send_text.response', {
        latency_ms: __evoLat,
        http_status: resp.status,
        error_kind: resp.status >= 500 ? '5xx' : '4xx',
      })
      return { ok: false, reason: `http_${resp.status}` }
    }
    const bodyText = await resp.text()
    try {
      const body = JSON.parse(bodyText)
      const sentId = body?.key?.id ?? body?.message?.key?.id ?? null
      if (sentId) _rememberOutboundId(dedupKey, String(sentId))
    } catch { /* corpo não-JSON: sem elo, comportamento inalterado */ }
    _recentSends.set(dedupKey, Date.now())
    markEvolutionHealthy(instance)
    console.log('💬 Message sent successfully')
    __mark({ trace_id: __traceId } as any, 'evolution.send_text.response', {
      latency_ms: __evoLat,
      http_status: resp.status,
      error_kind: 'ok',
    })
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('⚠️ Send error:', msg)
    const reason = msg.includes('dns') ? 'dns_failure'
      : msg.includes('timed out') || msg.includes('timeout') ? 'timeout'
      : 'network_error'
    try {
      const { mark } = await import('../_shared/observability/mark.ts')
      mark({ trace_id: (globalThis as any).__currentTraceId ?? null } as any, 'evolution.send_text.response', {
        error_kind: reason,
      })
    } catch { /* noop */ }
    return { ok: false, reason }
  }
}

// ─── Anti-silence timer: sends interim feedback if processing takes too long ──

/**
 * PR 4 — Mensagens de espera diferenciadas por turno.
 *
 * Cenário do bug (visto em produção):
 *   1) Usuário manda msg A → AXIA dispara "⏳ Estou analisando sua mensagem..."
 *   2) Usuário manda msg B antes da resposta → AXIA dispara EXATAMENTE a mesma
 *      copy de novo (idempotência é por messageId, não por phone).
 *   3) Aos 60s, ainda o "Ainda processando, mais um instante…" — frio.
 *
 * Solução: rastreamos o último interim_typing por TELEFONE (in-memory, 5min TTL).
 *   - 1ª vez no telefone (em 5min): copy padrão "Estou analisando…"
 *   - 2ª+ vez no MESMO telefone: copy "vi sua nova mensagem, já te respondo"
 *   - Follow-up (60s): copy acolhedora "Tô finalizando aqui…"
 */
const _phoneInterimTracker = new Map<string, { lastSentAt: number }>()
const PHONE_INTERIM_TTL_MS = 5 * 60_000
// Fix anti-spam: se já mandamos QUALQUER interim pro telefone nos últimos 30s,
// pulamos o próximo. Em rajada de 6+ mensagens em 2s, antes saíam 5 "estou
// analisando…" / "já vi sua nova msg" / "tô organizando" empilhados.
const INTERIM_SKIP_THROTTLE_MS = 30_000

function _phoneInterimWasRecent(phone: string): boolean {
  const clean = phone.replace('@s.whatsapp.net', '')
  const rec = _phoneInterimTracker.get(clean)
  if (!rec) return false
  if (Date.now() - rec.lastSentAt > PHONE_INTERIM_TTL_MS) {
    _phoneInterimTracker.delete(clean)
    return false
  }
  return true
}

function _phoneInterimAgeMs(phone: string): number | null {
  const clean = phone.replace('@s.whatsapp.net', '')
  const rec = _phoneInterimTracker.get(clean)
  if (!rec) return null
  return Date.now() - rec.lastSentAt
}

function _phoneInterimMark(phone: string) {
  const clean = phone.replace('@s.whatsapp.net', '')
  _phoneInterimTracker.set(clean, { lastSentAt: Date.now() })
}

/**
 * PR 5 — fallback L2 persistente em DB.
 * `_phoneInterimTracker` (Map em memória) só vale dentro do mesmo worker
 * Edge. Mensagens consecutivas frequentemente caem em workers diferentes,
 * fazendo a 2ª mensagem do usuário receber a copy padrão de novo.
 *
 * Estratégia: persistimos `last_interim_at` / `last_interim_kind` /
 * `last_interim_followup_sent` dentro de
 * `whatsapp_conversation_state.menu_payload` (chaves protegidas no
 * `writeState`). Leitura ANTES de enviar, escrita DEPOIS de enviar.
 */

/** Janela de rajada: um aviso inicial + no máximo uma continuação. */
const INTERIM_BURST_WINDOW_MS = 3 * 60_000

type InterimKind = 'text' | 'image' | 'audio'

interface InterimBurstState {
  ageMs: number | null
  kind: InterimKind | null
  followupSent: boolean
  messageId: string | null
}

async function _phoneInterimStateDb(supabase: any, phone: string): Promise<InterimBurstState> {
  const empty: InterimBurstState = { ageMs: null, kind: null, followupSent: false, messageId: null }
  if (!supabase) return empty
  try {
    const { data } = await supabase
      .from('whatsapp_conversation_state')
      .select('menu_payload')
      .eq('phone', phone)
      .maybeSingle()
    const payload = (data?.menu_payload as any) || {}
    const at = payload.last_interim_at
    if (!at) return empty
    const ageMs = Date.now() - new Date(at).getTime()
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= INTERIM_BURST_WINDOW_MS) return empty
    return {
      ageMs,
      kind: (payload.last_interim_kind as InterimKind) ?? null,
      followupSent: payload.last_interim_followup_sent === true,
      messageId: typeof payload.last_interim_message_id === 'string' ? payload.last_interim_message_id : null,
    }
  } catch (_e) {
    return empty
  }
}

async function _phoneInterimWasRecentDb(supabase: any, phone: string): Promise<boolean> {
  const st = await _phoneInterimStateDb(supabase, phone)
  return st.ageMs !== null
}

async function _phoneInterimMarkDb(
  supabase: any,
  phone: string,
  opts?: { kind?: InterimKind; followupSent?: boolean; messageId?: string },
): Promise<void> {
  if (!supabase) return
  try {
    const { data: existing } = await supabase
      .from('whatsapp_conversation_state')
      .select('menu_payload')
      .eq('phone', phone)
      .maybeSingle()
    const basePayload = (existing?.menu_payload && typeof existing.menu_payload === 'object')
      ? { ...existing.menu_payload }
      : {}
    ;(basePayload as any).last_interim_at = new Date().toISOString()
    if (opts?.kind) (basePayload as any).last_interim_kind = opts.kind
    if (typeof opts?.followupSent === 'boolean') {
      ;(basePayload as any).last_interim_followup_sent = opts.followupSent
    }
    if (opts?.messageId) (basePayload as any).last_interim_message_id = opts.messageId
    // 2026-06-27: passou de UPDATE pra UPSERT. Antes, quando o telefone ainda
    // não tinha row em whatsapp_conversation_state (primeiro turno), o mark
    // era pulado silenciosamente — e turnos seguintes processados em workers
    // Edge diferentes não viam o L1 in-memory nem o L2 em DB, gerando 2x
    // "⏳ Estou analisando" para o mesmo usuário em <30s.
    await supabase
      .from('whatsapp_conversation_state')
      .upsert({ phone, menu_payload: basePayload }, { onConflict: 'phone' })
  } catch (_e) {
    /* best-effort */
  }
}

function createInterimTimer(
  instance: string,
  remoteJid: string,
  messageType: 'text' | 'image' | 'audio',
  delayMs = 8000,
  messageId?: string | null,
  supabase?: any,
) {
  let fired = false
  let cancelled = false
  let followUpFired = false

  const firstInterim = messageType === 'text'
    ? '⏳ Recebi! Tô organizando aqui e já te respondo.'
    : messageType === 'image'
      ? '📸 Recebi seu comprovante! Tô lendo os dados e já te respondo.'
      : '🎙️ Recebi seu áudio! Tô escutando com calma e já te respondo aqui.'

  // Copy "já te vi" pra quando o usuário manda nova mensagem enquanto AXIA
  // ainda processa a anterior. Sai NO MÁXIMO UMA VEZ por rajada (janela de
  // 3min), e diferencia rajada de mesmo tipo x mistura (texto+imagem+áudio).
  const sameKindFollowUp = messageType === 'text'
    ? '👀 Recebi as mensagens seguintes. Estou lendo com atenção. 🧡'
    : messageType === 'image'
      ? '👀 Recebi as outras imagens. Estou lendo os comprovantes. 🧡'
      : '👀 Recebi os áudios seguintes. Estou ouvindo com atenção. 🧡'
  const mixedFollowUp = '👀 Recebi as próximas mensagens. Estou conferindo o que você enviou. 🧡'

  // ── Reassurance single-slot (30s) ──────────────────────────────────────────
  // Auditoria 2026-06-24: a cadência antiga (20s/55s/105s/170s) gerava de 3 a 5
  // mensagens "segura aí" em turnos longos (90-150s) sem entregar valor. Agora
  // só dispara UM follow-up aos 30s; demais slots ficam off por padrão e
  // podem ser reativados via `app_settings.whatsapp.wait_max_slot` (waitSwitch).
  // Detalhes: mem://features/whatsapp-wait-message-refinement
  const REASSURANCE_SLOTS: Array<{ slot: 1 | 2 | 3 | 4; delayMs: number }> = [
    { slot: 1, delayMs: 30_000 },
  ]
  const reassuranceTimers: number[] = []
  const reassuranceFired = new Set<number>()
  const armedAt = Date.now()
  // Tracker do envio EFETIVO do Slot 1 (preservado para reativação futura
  // dos slots 2-4 via app_settings; sem efeito enquanto SLOTS tem 1 entry).
  let slot1SentAt: number | null = null
  const SLOT2_MIN_GAP_AFTER_SLOT1_MS = 5_000

  const payloadKind: 'text' | 'audio' | 'image' | 'batch' =
    messageType === 'audio' ? 'audio'
    : messageType === 'image' ? 'image'
    : 'text'


  for (const { slot, delayMs: slotDelay } of REASSURANCE_SLOTS) {
    const t = setTimeout(async () => {
      if (cancelled) return
      try {
        const { getWaitSwitchState } = await import('../_shared/whatsapp/waitSwitch.ts')
        const sw = await getWaitSwitchState()
        if (!sw.enabled) return
        if (slot > sw.maxSlot) return

        // Fix anti-spam: pula reassurance se algum interim foi mandado
        // pra esse telefone nos últimos 30s. Evita stacking "estou
        // analisando" + "tô organizando" em rajadas.
        const skipThrottleEnv = flagEnabled('AXIA_INTERIM_THROTTLE_OFF')
        if (!skipThrottleEnv) {
          const ageMs = _phoneInterimAgeMs(remoteJid)
          if (ageMs !== null && ageMs < INTERIM_SKIP_THROTTLE_MS) {
            console.info('[reassurance_throttled]', JSON.stringify({
              slot, phone: remoteJid.replace('@s.whatsapp.net', ''), age_ms: ageMs,
            }))
            return
          }
        }

        // Slot 2 respeita ≥2s desde o envio efetivo do Slot 1 pra não chegar
        // colado no chat (mesmo timestamp). Se Slot 1 não enviou, sem delay.
        if (slot === 2 && slot1SentAt !== null) {
          const gap = Date.now() - slot1SentAt
          if (gap < SLOT2_MIN_GAP_AFTER_SLOT1_MS) {
            await new Promise((r) => setTimeout(r, SLOT2_MIN_GAP_AFTER_SLOT1_MS - gap))
          }
          if (cancelled) return
        }

        const { pickWaitPhrase } = await import('../_shared/whatsapp/waitPhrases.ts')
        const text = pickWaitPhrase({
          phone: remoteJid,
          slot,
          payloadKind,
        })
        const elapsedMs = Date.now() - armedAt
        console.info('[wait_message_sent]', JSON.stringify({
          slot,
          elapsed_ms: elapsedMs,
          payload_type: payloadKind,
          phone: remoteJid.replace('@s.whatsapp.net', ''),
        }))
        followUpFired = true
        reassuranceFired.add(slot)
        const sentRes = await sendOnceOutbound({
          instance,
          phone: remoteJid,
          text,
          kind: `interim_followup_s${slot}`,
          messageId,
        })
        if (sentRes?.ok && !sentRes?.skipped) {
          // Marca pra que o próximo timer/reassurance respeite o throttle.
          _phoneInterimMark(remoteJid)
        }
        if (slot === 1) slot1SentAt = Date.now()
      } catch (e) {
        console.warn('[wait_message_failed]', JSON.stringify({ slot, error: (e as Error).message }))
      }
    }, slotDelay)
    reassuranceTimers.push(t as unknown as number)
  }

  const timer = setTimeout(async () => {
    if (cancelled) return
    fired = true

    // PR 5 — avalia follow-up no DISPARO, consultando L1 (memória) E L2 (banco).
    const phoneClean = remoteJid.replace('@s.whatsapp.net', '')

    // Fix anti-spam interim: se já mandamos QUALQUER interim no telefone nos
    // últimos 30s, pulamos. Em rajada de mensagens, o usuário não precisa de
    // 5 "estou analisando" empilhados — a resposta final basta.
    const skipThrottleEnv = flagEnabled('AXIA_INTERIM_THROTTLE_OFF')
    if (!skipThrottleEnv) {
      const ageMs = _phoneInterimAgeMs(remoteJid)
      if (ageMs !== null && ageMs < INTERIM_SKIP_THROTTLE_MS) {
        console.info('[interim_throttled]', JSON.stringify({
          phone: phoneClean, age_ms: ageMs, throttle_ms: INTERIM_SKIP_THROTTLE_MS,
        }))
        return
      }
    }

    // Estado da rajada (janela de 3min), com lastro em banco: o L1 em memória
    // não vale entre workers Edge distintos.
    const dbState = await _phoneInterimStateDb(supabase, phoneClean)
    if (messageId && dbState.messageId === messageId) {
      console.info('[interim_same_message_suppressed]', JSON.stringify({
        phone: phoneClean, message_id: messageId,
      }))
      return
    }
    let trackerSource: 'memory' | 'db' | 'miss' = 'miss'
    let isFollowUpTurn = _phoneInterimWasRecent(remoteJid)
    if (isFollowUpTurn) {
      trackerSource = 'memory'
    } else if (dbState.ageMs !== null) {
      isFollowUpTurn = true
      trackerSource = 'db'
    }

    // I.27: "recebi as mensagens seguintes" é FATO da fila, não de relógio.
    // Aviso recente não prova rajada (30/10, Rocsano: 1 áudio às 13:11 ouviu
    // "os áudios seguintes" porque houve aviso às 13:09). Só é continuação
    // se existir OUTRA mensagem do mesmo telefone ainda na fila.
    if (isFollowUpTurn && supabase) {
      try {
        let q = supabase
          .from('message_queue')
          .select('id', { count: 'exact', head: true })
          .eq('phone', phoneClean)
          .in('status', ['pending', 'processing'])
        if (messageId) q = q.neq('message_id', messageId)
        const { count, error } = await q
        if (!error && (count ?? 0) === 0) {
          isFollowUpTurn = false
          trackerSource = 'miss'
        }
      } catch { /* sem prova da fila, mantém o estado anterior */ }
    }

    // Uma rajada = um aviso inicial + no máximo UMA continuação.
    if (isFollowUpTurn && dbState.followupSent && !skipThrottleEnv) {
      console.info('[interim_burst_suppressed]', JSON.stringify({
        phone: phoneClean, kind: messageType, age_ms: dbState.ageMs,
      }))
      return
    }

    const isMixedBurst = isFollowUpTurn && !!dbState.kind && dbState.kind !== messageType
    const interimText = isFollowUpTurn
      ? (isMixedBurst ? mixedFollowUp : sameKindFollowUp)
      : firstInterim
    console.log(`⏱️ Interim timer fired (${delayMs}ms, type=${messageType}, follow_up_turn=${isFollowUpTurn}, tracker=${trackerSource})`)
    console.info('[interim_tracker_source]', JSON.stringify({
      phone: phoneClean, source: trackerSource, follow_up: isFollowUpTurn, mixed: isMixedBurst,
    }))
    // Veto do aviso órfão: entre o disparo do timer e o envio existem awaits
    // (tracker em memória + banco). Se a resposta final saiu nesse meio, o
    // "estou analisando" chegaria DEPOIS do recibo. Cancelado é cancelado.
    if (cancelled) {
      console.info('[interim_vetoed_after_answer]', JSON.stringify({ phone: phoneClean }))
      return
    }
    const result = await sendOnceOutbound({
      instance,
      phone: remoteJid,
      text: interimText,
      kind: 'interim_typing',
      messageId,
    })

    if (result?.ok && !result?.skipped) {
      _phoneInterimMark(remoteJid)
      _phoneInterimMarkDb(supabase, phoneClean, {
        // O tipo do PRIMEIRO aviso ancora a rajada; a continuação preserva.
        kind: isFollowUpTurn ? (dbState.kind ?? messageType) : messageType,
        followupSent: isFollowUpTurn ? true : false,
        messageId: messageId ?? undefined,
      }).catch(() => {})
    }
  }, delayMs)

  console.log(`⏱️ Interim timer armed (${delayMs}ms, type=${messageType}; reassurance: single slot @30s)`)

  return {
    cancel: () => {
      cancelled = true
      clearTimeout(timer)
      for (const t of reassuranceTimers) clearTimeout(t)
      const pending = REASSURANCE_SLOTS.length - reassuranceFired.size
      if (!fired) console.log('⏱️ Interim timer cancelled (fast response)')
      if (reassuranceFired.size > 0 || pending < REASSURANCE_SLOTS.length) {
        console.info('[wait_message_cancelled]', JSON.stringify({
          fired_slots: Array.from(reassuranceFired),
          cancelled_remaining: pending,
          elapsed_ms: Date.now() - armedAt,
        }))
      }
      void followUpFired
    },
    wasFired: () => fired,
  }
}

// ─── Identidade por telefone (qualquer DDI) ───────────────────────────────────
//
// PROIBIDO reintroduzir normalização BR-cêntrica aqui: a chave canônica é
// `profiles.phone_normalized` e as variantes vêm de `_shared/phoneNormalize.ts`.



// ─── Resolve phone user within org context ─────────────────────────────────────

interface PhoneUserResult {
  status: 'active' | 'inactive_plan' | 'phone_not_found' | 'banned'
  userId: string | null
  userName: string | null
  planStatus: string | null
  orgId: string | null
  orgType: string | null
  isOrgOwner: boolean
  /** Sub-reason when status === 'inactive_plan' */
  inactiveReason?: 'expired_trial' | 'expired_paid' | 'suspended' | 'unknown'
  /** Locale isolation fields (pt-BR = frozen BR trail; intl = international trail) */
  locale?: 'pt-BR' | 'intl'
  localeSource?: 'ddi_default' | 'user_override'
  defaultCurrency?: string
  phoneCountryCode?: string
  /**
   * Espaços do usuário (memberships ativas) — SÓ presente quando há 2+.
   * O envelope oferta como `w1`/`w2`; o modelo escolhe pelo id e o resolver
   * traduz no org_id real. Sem sinal na fala, o destino é o espaço pessoal.
   */
  workspaces?: Array<{ id: string; orgId: string; name: string; type: string; isDefault?: boolean }>
}

const ACTIVE_PLANS = [
  'pessoal', 'pessoal_plus', 'casal', 'casal_plus', 'empresarial', 'empresarial_plus',
  'trial', 'basico', 'prata', 'ouro', 'diamante',
  'pf_essencial', 'pf_casal', 'pf_avancado', 'pf_ilimitado',
  'pj_starter', 'pj_business', 'pj_enterprise'
]

/**
 * Mirrors `isAccessBlocked` from src/components/auth/ProtectedRoute.tsx — single source of truth.
 * Returns inactive sub-reason or null if access is granted.
 */
function evaluateAccessBlock(o: { plan_status: string | null; trial_expires_at: string | null; stripe_subscription_id: string | null }): 'expired_trial' | 'expired_paid' | 'suspended' | null {
  const status = o.plan_status || ''
  if (status === 'suspended') return 'suspended'
  if (status === 'expired_trial') return 'expired_trial'
  // Active Stripe subscription — never block
  if (o.stripe_subscription_id) return null
  // Lifetime promo (year >= 2099) — never block
  if (o.trial_expires_at && new Date(o.trial_expires_at).getFullYear() >= 2099) return null
  const now = new Date()
  // Trial without expiration — block
  if (status === 'trial' && !o.trial_expires_at) return 'expired_trial'
  // Trial with expired date
  if (status === 'trial' && o.trial_expires_at && new Date(o.trial_expires_at) < now) return 'expired_trial'
  // Paid plan with expired date and no Stripe — block
  if (o.trial_expires_at && new Date(o.trial_expires_at) < now) return 'expired_paid'
  return null
}

async function resolvePhoneUser(supabase: any, phone: string, apiKeyOrgId: string | null): Promise<PhoneUserResult> {
  const { canonical, legacy } = phoneVariantsForLookup(phone)
  console.log(`🔍 Searching phone: canonical=${canonical} legacy=${legacy.join(',')}`)

  // Número selado pelo admin: silêncio total, mesmo sem cadastro. Vem ANTES de
  // qualquer busca — bloqueio é da pessoa, não do cadastro.
  try {
    const { data: blocked } = await supabase.rpc('is_identifier_blocked', { _email: null, _phone: canonical || phone })
    if (blocked === true) {
      console.warn(`[blocked_identifier_silenced] ${JSON.stringify({ tail: String(phone).slice(-4) })}`)
      return { status: 'banned', userId: null, userName: null, planStatus: null, orgId: null, orgType: null, isOrgOwner: false }
    }
  } catch (e) {
    console.warn('[blocklist_lookup_failed]', String((e as Error)?.message ?? e))
  }

  const SELECT = 'user_id, full_name, phone, phone_normalized, organization_id, locale, locale_source, default_currency, phone_country_code'

  // 1) Chave canônica (`phone_normalized`) — funciona para qualquer DDI.
  let profiles: any[] | null = null
  if (canonical) {
    const { data, error } = await supabase
      .from('profiles')
      .select(SELECT)
      .eq('phone_normalized', canonical)
      .order('created_at', { ascending: true })
      .limit(5)
    if (error) console.warn(`⚠️ Phone lookup error (canonical): ${error.message}`)
    profiles = data && data.length ? data : null
  }

  // 2) Rede de segurança: perfis legados com `phone` em formato antigo.
  if (!profiles) {
    const { data, error } = await supabase
      .from('profiles')
      .select(SELECT)
      .in('phone', legacy)
      .order('created_at', { ascending: true })
      .limit(5)
    if (error) console.warn(`⚠️ Phone lookup error (legacy): ${error.message}`)
    profiles = data && data.length ? data : null
    if (profiles) console.log(`ℹ️ [phone_lookup_legacy_hit] canonical=${canonical}`)
  }

  if (profiles && profiles.length > 1) {
    console.warn(`⚠️ DUPLICATE PHONE DETECTED: ${profiles.length} profiles for ${canonical}. Prioritizing API key org.`)
  }

  // Prioritize profile matching the API key's organization_id when duplicates exist
  let profile = profiles?.[0] || null
  if (profiles && profiles.length > 1 && apiKeyOrgId) {
    const matchingProfile = profiles.find((p: any) => p.organization_id === apiKeyOrgId)
    if (matchingProfile) {
      profile = matchingProfile
      console.log(`✅ Resolved duplicate phone to API key org: ${apiKeyOrgId}`)
    }
  }

  if (!profile || !profile.organization_id) {
    console.log(`❌ Phone not found in any organization. canonical=${canonical}`)
    // Sonda: descasamento de formato (mesmo sufixo de 8 dígitos, chave diferente)
    try {
      const tail = canonical.slice(-8)
      if (tail.length === 8) {
        const { data: near } = await supabase
          .from('profiles')
          .select('phone, phone_normalized, phone_country_code')
          .like('phone_normalized', `%${tail}`)
          .limit(1)
        if (near && near.length) {
          console.warn(`[phone_lookup_near_miss] ${JSON.stringify({ received: canonical, stored: near[0].phone_normalized, stored_raw: near[0].phone, ddi: near[0].phone_country_code })}`)
        }
      }
    } catch { /* sonda nunca quebra o turno */ }
    return { status: 'phone_not_found', userId: null, userName: null, planStatus: null, orgId: null, orgType: null, isOrgOwner: false }
  }


  const userOrgId = profile.organization_id
  const locale = (profile.locale as 'pt-BR' | 'intl') || 'pt-BR'
  const localeSource = (profile.locale_source as 'ddi_default' | 'user_override') || 'ddi_default'
  const defaultCurrency = (profile.default_currency as string) || 'BRL'
  const phoneCountryCode = (profile.phone_country_code as string) || '+55'
  console.log(`🔍 Found user ${profile.full_name} in org ${userOrgId} | locale: ${locale} (${localeSource})`)

  // Conta bloqueada pelo administrador: a porta do WhatsApp fecha junto com a do app.
  try {
    const { data: banRow } = await supabase
      .from('user_bans')
      .select('banned')
      .eq('user_id', profile.user_id)
      .maybeSingle()
    if (banRow?.banned) {
      console.warn(`[banned_account_blocked] ${JSON.stringify({ user_id: profile.user_id, org_id: userOrgId })}`)
      return {
        status: 'banned',
        userId: profile.user_id,
        userName: profile.full_name,
        planStatus: null,
        orgId: userOrgId,
        orgType: null,
        isOrgOwner: false,
      }
    }
  } catch (e) {
    console.warn('[ban_lookup_failed]', String((e as Error)?.message ?? e))
  }


  const [orgRes, roleRes] = await Promise.all([
    supabase.from('organizations').select('plan_status, type, trial_expires_at, stripe_subscription_id').eq('id', userOrgId).single(),
    // Dono é papel NESTA org (membership), nunca `user_roles` global.
    supabase.from('organization_memberships').select('role').eq('user_id', profile.user_id).eq('organization_id', userOrgId).eq('role', 'owner').eq('active', true).maybeSingle(),
  ])

  let convOrgId = userOrgId
  let planStatus = orgRes.data?.plan_status || 'expired'
  let orgType = orgRes.data?.type || 'individual'
  const isOrgOwner = !!roleRes.data

  // Single source of truth aligned with frontend ProtectedRoute
  let blockReason = orgRes.data ? evaluateAccessBlock(orgRes.data) : 'unknown' as const
  let isActive = ACTIVE_PLANS.includes(planStatus) && !blockReason

  // Quem tem dois espaços paga por espaço. A porta do WhatsApp é do VÍNCULO:
  // se o espaço aberto na tela está sem plano mas outro espaço vinculado está
  // em dia, a conversa acontece por esse — o roteamento por fala decide depois
  // onde o lançamento entra.
  if (!isActive) {
    try {
      const { data: otherOrgs } = await supabase
        .from('organization_memberships')
        .select('organization_id, organizations(plan_status, type, trial_expires_at, stripe_subscription_id)')
        .eq('user_id', profile.user_id)
        .eq('active', true)
      const candidate = (otherOrgs || []).find((m: any) => {
        if (m.organization_id === userOrgId || !m.organizations) return false
        const status = m.organizations.plan_status || 'expired'
        return ACTIVE_PLANS.includes(status) && !evaluateAccessBlock(m.organizations)
      })
      if (candidate) {
        console.log(`🔁 [conversation_org_from_membership] tela=${userOrgId}(${planStatus}) → ativo=${candidate.organization_id}(${(candidate as any).organizations.plan_status})`)
        convOrgId = candidate.organization_id
        planStatus = (candidate as any).organizations.plan_status
        orgType = (candidate as any).organizations.type || 'individual'
        blockReason = null as any
        isActive = true
      }
    } catch (e) {
      console.warn('[conversation_org_fallback_failed]', String((e as Error)?.message ?? e))
    }
  }

  console.log(`👤 Found user: ${profile.full_name} | Org: ${convOrgId} | Type: ${orgType} | Plan: ${planStatus} | Active: ${isActive} | BlockReason: ${blockReason || 'none'} | OrgOwner: ${isOrgOwner} | Locale: ${locale}`)

  if (!isActive) {
    return {
      status: 'inactive_plan',
      userId: profile.user_id,
      userName: profile.full_name,
      planStatus,
      orgId: convOrgId,
      orgType,
      isOrgOwner,
      inactiveReason: (blockReason || 'unknown') as PhoneUserResult['inactiveReason'],
      locale,
      localeSource,
      defaultCurrency,
      phoneCountryCode,
    }
  }


  // Espaços do usuário: 1 query indexada por user_id; só vira contexto quando
  // há 2+ (quem tem um espaço só não paga custo de envelope nem de decisão).
  let workspaces: PhoneUserResult['workspaces']
  try {
    const { data: membershipRows } = await supabase
      .from('organization_memberships')
      .select('organization_id, organizations(name, type, plan_status, trial_expires_at, stripe_subscription_id)')
      .eq('user_id', profile.user_id)
      .eq('active', true)
    if (membershipRows && membershipRows.length >= 2) {
      // Pessoal primeiro (destino padrão sem sinal). Exceção: quando só UM
      // espaço tem acesso pago ativo (ex.: colaborador com Pessoal Gratuito +
      // Empresa paga), esse é o padrão — o Gratuito continua na lista.
      const paidOf = (m: any) => {
        const o = m.organizations
        return !!o && ACTIVE_PLANS.includes(o.plan_status || '') && !evaluateAccessBlock(o)
      }
      const paidCount = membershipRows.filter(paidOf).length
      const sorted = [...membershipRows].sort((a: any, b: any) => {
        const aPersonal = a.organizations?.type !== 'company' ? 0 : 1
        const bPersonal = b.organizations?.type !== 'company' ? 0 : 1
        return aPersonal - bPersonal
      })
      workspaces = sorted.map((m: any, i: number) => ({
        id: `w${i + 1}`,
        orgId: m.organization_id as string,
        name: (m.organizations?.name as string) || 'Minha organização',
        type: (m.organizations?.type as string) || 'individual',
        isDefault: paidCount === 1 && paidOf(m),
      }))
      console.log(`🏢 [workspaces] ${workspaces.length} espaços: ${workspaces.map(w => `${w.id}=${w.name}(${w.type})`).join(', ')}`)
    }
  } catch (e) {
    console.warn('[workspaces_lookup_failed]', String((e as Error)?.message ?? e))
  }

  return { status: 'active', userId: profile.user_id, userName: profile.full_name, planStatus, orgId: convOrgId, orgType, isOrgOwner, locale, localeSource, defaultCurrency, phoneCountryCode, workspaces }
}

// ─── Welcoming messages for blocked scenarios ──────────────────────────────────

/**
 * Detecta a intenção de uma mensagem de lead SEM cadastro pra escolher o copy
 * de venda mais adequado. Heurísticas simples e baratas (zero IA, zero tokens).
 */
function detectLeadIntent(rawText: string | null | undefined): LeadIntent {
  const t = (rawText || '').trim().toLowerCase()
  if (!t) return 'greeting'

  // Saudação pura — curta e cumprimento típico
  const greetings = /^(oi|ola|olá|opa|eai|e ai|bom dia|boa tarde|boa noite|hello|hi|hey|tudo bem|tudo bom|hi axia|oi axia)\.?\!?\??$/
  if (greetings.test(t) || t.length <= 4) return 'greeting'

  // Objection: dúvida, desconfiança, comparação, preço como objeção
  // (atenção: vem ANTES de pricing pra capturar "tá caro", "muito caro")
  if (/\b(caro|carinho|salgado|muito caro|tá caro|ta caro|nao confio|não confio|desconfio|seguro|seguranç|privacid|meus dados|lgpd|ja uso|já uso|planilha|excel|tenho duvida|tenho dúvida|to em duvida|tô em dúvida|vale a pena|vale apena|funciona mesmo|golpe|confiavel|confiável|melhor que|diferenç|diferente de)\b/.test(t)) {
    return 'objection'
  }

  // Discovery: quer conhecer, demo, "como funciona", agendar conversa
  if (/\b(quero conhecer|conhecer (o |a )?axia|saber mais|me explica|me conta|como funciona|como que funciona|o que (e|é) (o |a )?axia|que (e|é) (isso|axia)|agendar|marcar|demo|demonstra|apresenta|tem app|aplicativo|site|funcionalidade|recurso)\b/.test(t)) {
    return 'discovery'
  }

  // Pricing: pergunta sobre valores/planos/quanto custa/assinatura
  if (/\b(quanto custa|quanto e|quanto é|valor|valores|preç|preco|plano|planos|assinatura|mensalidade|cobrança|cobranca|pagar|gratuit|trial|teste grát|teste grati)\b/.test(t)) {
    return 'pricing'
  }

  // Financial: tenta registrar gasto/receita ou pergunta sobre saldo/gastos
  // - número (R$ ou solto) + palavra
  // - palavras-chave de transação
  const hasMoney = /\d{1,3}([.,]\d{1,3})?\s*(reais|real|r\$|rs|conto|pila)?/.test(t)
  const txWords = /\b(gastei|gastar|paguei|pagar|comprei|comprar|recebi|receber|salario|salário|ifood|mercado|uber|99|gasolin|farmacia|farmácia|aluguel|conta de luz|saldo|extrato|relatorio|relatório|orcamento|orçamento|meta|sonho|aporte|investimento|fatura|cartao|cartão)\b/.test(t)
  if (hasMoney || txWords) return 'financial'

  return 'other'
}

/**
 * Captura/atualiza o lead na tabela whatsapp_leads. Fire-and-forget — nunca
 * bloqueia a resposta, nunca quebra a edge se falhar.
 *
 * @param source       'whatsapp_organic' (sem cadastro) | 'whatsapp_churned' (cancelou/venceu)
 * @param churnReason  motivo do bloqueio quando source='whatsapp_churned'
 */
async function captureWhatsappLead(
  supabase: any,
  phone: string,
  name: string | null,
  rawText: string | null,
  intent: LeadIntent,
  source: 'whatsapp_organic' | 'whatsapp_churned' = 'whatsapp_organic',
  churnReason: string | null = null,
): Promise<{ messageCount: number }> {
  try {
    const { data: existing } = await supabase
      .from('whatsapp_leads')
      .select('id, message_count')
      .eq('phone', phone)
      .maybeSingle()

    if (existing) {
      const newCount = (existing.message_count || 0) + 1
      const update: Record<string, unknown> = {
        name: name || undefined,
        last_intent: intent,
        last_message: (rawText || '').slice(0, 500),
        message_count: newCount,
        last_contacted_at: new Date().toISOString(),
      }
      if (source === 'whatsapp_churned') {
        update.source = 'whatsapp_churned'
        update.churn_reason = churnReason
      }
      await supabase
        .from('whatsapp_leads')
        .update(update)
        .eq('id', existing.id)
      return { messageCount: newCount }
    }

    await supabase.from('whatsapp_leads').insert({
      phone,
      name: name || null,
      last_intent: intent,
      last_message: (rawText || '').slice(0, 500),
      message_count: 1,
      source,
      churn_reason: churnReason,
    })
    return { messageCount: 1 }
  } catch (e) {
    console.warn('[whatsapp-lead-capture] failed:', (e as Error).message)
    return { messageCount: 1 }
  }
}

/**
 * Mapeia o `inactiveReason` do phoneUser pro `reason` do AccessGateResult
 * (formato esperado pelo renderAccessBlock).
 */
function mapInactiveReasonToGate(
  reason?: 'expired_trial' | 'expired_paid' | 'suspended' | 'unknown',
): { allowed: false; reason: 'expired_trial' | 'expired_paid' | 'suspended' | 'inactive_plan' } {
  if (reason === 'expired_trial' || reason === 'expired_paid' || reason === 'suspended') return { allowed: false, reason }
  return { allowed: false, reason: 'inactive_plan' }
}

function getWelcomingMessage(
  status: 'inactive_plan' | 'phone_not_found',
  userName: string | null,
  inactiveReason?: 'expired_trial' | 'expired_paid' | 'suspended' | 'unknown',
  leadIntent: LeadIntent = 'greeting',
  messageCount = 1,
): string {
  if (status === 'inactive_plan') {
    // Delega 100% pro renderAccessBlock — fonte única de verdade do tom (5 reasons,
    // intent-aware, anti-bordão). Não duplica copy aqui.
     const gateReason = mapInactiveReasonToGate(inactiveReason)
    return v2RenderAccessBlock(
       gateReason,
      userName,
      leadIntent,
      messageCount,
    )
  }
  // phone_not_found — delega 100% pro render.ts (fonte única da verdade do tom de voz)
  return v2RenderFirstContactNoAuth(userName, leadIntent)
}

// ─── Greeting reply builder ────────────────────────────────────────────────────
// FONTE ÚNICA DA VERDADE: delega 100% pro render.ts do pipeline v2.
// NÃO adicionar templates inline aqui — qualquer mudança de tom de voz vai pro render.ts.

function buildGreetingReply(p: {
  firstName: string
  isFirstContact: boolean
  isTrial: boolean
  trialEndsLabel: string
}): string {
  if (p.isFirstContact) {
    return v2RenderFirstContact(p.firstName)
  }
  return v2RenderReturning({
    name: p.firstName,
    isTrial: p.isTrial,
    trialEndsLabel: p.trialEndsLabel,
  })
}

// ─── Load conversation history for context ─────────────────────────────────────

async function loadConversationHistory(supabase: any, phone: string, orgId: string | null): Promise<Array<{ role: string; content: string }>> {
  const cutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()

  let query = supabase
    .from('whatsapp_conversations')
    .select('role, content, created_at, metadata')
    .eq('phone', phone)
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(6)

  if (orgId) query = query.eq('organization_id', orgId)

  const { data } = await query
  let messages = (data || []).reverse()

  // Filter out plan limit/block messages — AI must NEVER see these to avoid hallucination
  messages = messages.filter((m: any) => {
    const meta = m.metadata || {}
    if (meta.status === 'blocked_plan_limit' || meta.status === 'blocked_no_plan') return false
    // Filter __processing__ placeholders
    if (m.content === '__processing__') return false
    // Filter hallucinated limit messages (AI copies that lack the metadata status)
    if (m.role === 'assistant') {
      const text = (m.content || '').toLowerCase()
      if (text.includes('usou todas as suas') || text.includes('usou todos os seus')) return false
      if (text.includes('plano está pausado') && text.includes('não está conseguindo usar')) return false
      if (text.includes('atingiu o limite')) return false
    }
    return true
  })

  // ─── Interaction scoping: truncate history after last resolved register ───
  // Find the last assistant message with action='register' (a completed transaction)
  const CORRECTION_KEYWORDS = ['cancela', 'errou', 'errado', 'desfaz', 'não foi isso', 'tá errado', 'está errado', 'corrige', 'anula']
  let lastResolvedIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant') {
      const meta = (m as any).metadata || {}
      if (meta.action === 'register' || meta.interaction_status === 'resolved') {
        // Check if any subsequent USER message indicates a correction
        const hasCorrection = messages.slice(i + 1).some((sub: any) =>
          sub.role === 'user' && CORRECTION_KEYWORDS.some(kw => (sub.content || '').toLowerCase().includes(kw))
        )
        if (!hasCorrection) {
          lastResolvedIdx = i
          break
        }
      }
    }
  }

  // If we found a resolved interaction, only keep messages AFTER it
  // BUT: don't truncate if the last assistant message was an ask_clarification (user may be answering)
  const lastAssistantMsg = messages.filter((m: any) => m.role === 'assistant').pop()
  const lastAssistantMeta = (lastAssistantMsg as any)?.metadata || {}
  const lastWasClarification = lastAssistantMeta.action === 'ask_clarification'

  // Check if the resolved interaction is very recent (< 2 min) — preserve context for follow-up instructions
  const resolvedMsg = lastResolvedIdx >= 0 ? messages[lastResolvedIdx] : null
  const resolvedAge = resolvedMsg?.created_at
    ? Date.now() - new Date(resolvedMsg.created_at).getTime()
    : Infinity
  const isVeryRecent = resolvedAge < 2 * 60 * 1000 // 2 minutes

  if (lastResolvedIdx >= 0 && lastResolvedIdx < messages.length - 1 && !lastWasClarification && !isVeryRecent) {
    console.log(`✂️ Truncating history: discarding ${lastResolvedIdx + 1} msgs before last resolved interaction`)
    messages = messages.slice(lastResolvedIdx + 1)
  } else if (isVeryRecent) {
    console.log(`📌 Preserving history: last register was ${Math.round(resolvedAge / 1000)}s ago (< 2min)`)
  } else if (lastWasClarification) {
    console.log(`📌 Preserving full history: last assistant action was ask_clarification`)
  }

  // ─── Repetition detection: if last N assistant messages have same amount, truncate ───
  const assistantMessages = messages.filter((m: any) => m.role === 'assistant')
  if (assistantMessages.length >= 3) {
    const recentAmounts = assistantMessages.slice(-3).map((m: any) => {
      const meta = (m as any).metadata || {}
      return meta.amount || meta.transaction_id ? JSON.stringify({ amount: meta.amount, tid: meta.transaction_id }) : null
    }).filter(Boolean)
    
    if (recentAmounts.length >= 3 && new Set(recentAmounts).size === 1) {
      console.log('⚠️ Repetition loop detected in history, truncating to last 2 messages only')
      messages = messages.slice(-2)
    }
  }

  return messages.map((m: any) => ({ role: m.role, content: m.content }))
}

// ─── Find matching recurring entry to avoid duplicates ─────────────────────────

async function findMatchingRecurring(
  supabase: any,
  orgId: string,
  type: 'income' | 'expense',
  category: string | null,
  amount: number,
  description: string | null
): Promise<{ id: string; valor: number; descricao: string; categoria: string | null; subcategoria: string | null } | null> {
  const table = type === 'income' ? 'contas_receber' : 'contas_pagar'
  const now = new Date()
  const monthStart = (() => { const b = new Date(now.getTime() - 3*60*60*1000); return new Date(b.getFullYear(), b.getMonth(), 1).toISOString().split('T')[0]; })()
  const monthEnd = (() => { const b = new Date(now.getTime() - 3*60*60*1000); return new Date(b.getFullYear(), b.getMonth() + 1, 0).toISOString().split('T')[0]; })()

  console.log(`🔍 Checking ${table} for recurring match: org=${orgId}, cat=${category}, amount=${amount}, month=${monthStart}~${monthEnd}`)

  let query = supabase
    .from(table)
    .select('id, valor, descricao, categoria, subcategoria')
    .eq('organization_id', orgId)
    .eq('status', 'pendente')
    .eq('recorrente', true)
    .gte('data_vencimento', monthStart)
    .lte('data_vencimento', monthEnd)

  if (category) {
    query = query.eq('categoria', category)
  }

  const { data, error } = await query

  if (error) {
    console.warn(`⚠️ Error querying ${table} for recurring:`, error.message)
    return null
  }

  if (!data || data.length === 0) {
    console.log(`ℹ️ No recurring match found in ${table}`)
    return null
  }

  let candidates = data
  if (amount > 0) {
    candidates = data.filter((r: any) => {
      const ratio = Math.abs(r.valor - amount) / Math.max(r.valor, amount)
      return ratio <= 0.2
    })
  }

  if (candidates.length === 0) {
    console.log(`ℹ️ Recurring entries found but values differ too much (>20%)`)
    return null
  }

  // Filter by description similarity when available
  if (description && candidates.length > 0) {
    const descNorm = description.toLowerCase()
    const descFiltered = candidates.filter((r: any) => {
      const rDesc = (r.descricao || '').toLowerCase()
      return rDesc.includes(descNorm) || descNorm.includes(rDesc)
        || descNorm.split(/\s+/).some((w: string) => w.length >= 4 && rDesc.includes(w))
        || rDesc.split(/\s+/).some((w: string) => w.length >= 4 && descNorm.includes(w))
    })
    if (descFiltered.length > 0) {
      candidates = descFiltered
    } else {
      console.log(`ℹ️ Recurring entries found but descriptions don't match: AI="${description}" vs DB="${candidates.map((c: any) => c.descricao).join(', ')}"`)
      return null
    }
  }

  if (amount > 0 && candidates.length > 1) {
    candidates.sort((a: any, b: any) => Math.abs(a.valor - amount) - Math.abs(b.valor - amount))
  }

  const match = candidates[0]
  console.log(`✅ Found recurring match in ${table}: id=${match.id}, valor=${match.valor}, desc=${match.descricao}`)
  return match
}

// ─── [Bug I+B] Check for recent duplicate entries ────────────────────────
// Two-layer dedup:
//   Layer 1 (default): 30min window for general "valor+categoria+descricao similar"
//   Layer 2 (media only): 24h window when isMediaMessage=true AND descricao matches
//                         exactly (case/accent-insensitive). Catches re-sent Nubank/bank
//                         push notifications where the user forwards the same screenshot
//                         hours later thinking it didn't register.

// ─── POST-REGISTRATION ALERTS ─────────────────────────────────────────────
// Implementação movida para `_shared/postRegistrationAlerts.ts` para ser
// compartilhada entre o agente legacy (este arquivo) e o Pipeline V2
// (`pipeline-v2.ts`). Importada no topo. Comportamento inalterado.

async function checkRecentDuplicate(
  supabase: any,
  orgId: string,
  type: 'income' | 'expense',
  amount: number,
  category?: string | null,
  description?: string | null,
  isMediaMessage: boolean = false
): Promise<{ id: string; valor: number; descricao: string; categoria: string | null; subcategoria: string | null; created_at: string } | null> {
  const THIRTY_MIN_MS = 30 * 60 * 1000
  const TWENTY_FOUR_H_MS = 24 * 60 * 60 * 1000
  const windowMs = isMediaMessage ? TWENTY_FOUR_H_MS : THIRTY_MIN_MS
  const windowLabel = isMediaMessage ? '24h (media)' : '30min'
  const since = new Date(Date.now() - windowMs).toISOString()
  const table = type === 'income' ? 'contas_receber' : 'contas_pagar'

  const lowerBound = amount * 0.95
  const upperBound = amount * 1.05

  console.log(`🔍 Dedup check: window=${windowLabel} ${table} org=${orgId}, amount=${amount} (${lowerBound}~${upperBound}), cat=${category || 'any'}, desc="${description || ''}", isMedia=${isMediaMessage}, since=${since}`)

  const { data, error } = await supabase
    .from(table)
    .select('id, valor, descricao, categoria, subcategoria, created_at')
    .eq('organization_id', orgId)
    .gte('created_at', since)
    .gte('valor', lowerBound)
    .lte('valor', upperBound)
    .order('created_at', { ascending: false })
    .limit(20)

  if (error) {
    console.warn(`⚠️ Dedup check error: ${error.message}`)
    return null
  }

  if (!data || data.length === 0) {
    console.log(`✅ No duplicate found in ${table} (window=${windowLabel})`)
    return null
  }

  const descStripped = description ? stripAccents(description.toLowerCase().trim()) : ''
  const catStripped = category ? stripAccents(category.toLowerCase().trim()) : ''
  const thirtyMinCutoff = Date.now() - THIRTY_MIN_MS

  const realDup = data.find((d: any) => {
    const createdMs = new Date(d.created_at).getTime()
    const isWithin30Min = createdMs >= thirtyMinCutoff
    const dCat = stripAccents((d.categoria || '').toLowerCase().trim())
    const dDesc = stripAccents((d.descricao || '').toLowerCase().trim())

    // Layer 1 — within 30min: standard "category match + description similar" rule
    if (isWithin30Min) {
      if (catStripped && d.categoria && dCat !== catStripped) return false
      if (descStripped && d.descricao) {
        if (!dDesc.includes(descStripped) && !descStripped.includes(dDesc) && dDesc !== descStripped) return false
      }
      return true
    }

    // Layer 2 — between 30min and 24h: only catches MEDIA messages with EXACT
    // description match (= same OCR transcription = same forwarded notification)
    if (!isMediaMessage) return false
    if (!descStripped || !d.descricao) return false
    if (dDesc !== descStripped) return false
    if (catStripped && d.categoria && dCat !== catStripped) return false
    console.log(`🔍 MediaDup: hash match (exact descricao) for id=${d.id}, ${Math.round((Date.now() - createdMs) / 60000)}min ago`)
    return true
  })

  if (realDup) {
    const agoMs = Date.now() - new Date(realDup.created_at).getTime()
    const agoMin = Math.round(agoMs / 60000)
    console.log(`⚠️ DUPLICATE DETECTED in ${table} (window=${windowLabel}): id=${realDup.id}, valor=${realDup.valor}, desc="${realDup.descricao}", cat=${realDup.categoria}, ${agoMin}min ago`)
    return realDup
  }

  console.log(`✅ Same-amount entries found but no real duplicate match (window=${windowLabel})`)
  return null
}

// ─── [NEW] Server-side keyword extraction (mirror of src/lib/classificationLearning.ts) ──────

const SRV_GENERIC_TERMS = new Set([
  'outros', 'despesa', 'receita', 'pagamento', 'conta', 'valor', 'gasto',
  'compra', 'venda', 'servico', 'serviço', 'taxa', 'tarifa', 'parcela',
  'teste', 'test', 'isso', 'aqui', 'agora', 'ali', 'eles', 'essa', 'esse',
  'algo', 'nada', 'tudo', 'coisa', 'sera', 'será', 'foi', 'era',
])

// Validates a learned/applied keyword. Rejects generic terms, short tokens, and pure numbers.
function isValidLearnableKeyword(kw: string | null | undefined): boolean {
  if (!kw) return false
  const trimmed = kw.trim().toLowerCase()
  if (trimmed.length < 4) return false
  if (/^[0-9]+$/.test(trimmed)) return false
  // Reject if ANY token is generic OR if all tokens are generic
  const tokens = trimmed.split(/\s+/)
  const hasNonGeneric = tokens.some(t => t.length >= 4 && !SRV_GENERIC_TERMS.has(t) && !/^[0-9]+$/.test(t))
  return hasNonGeneric
}

function extractKeywordSrv(fornecedor?: string | null, description?: string | null): string | null {
  const raw = (fornecedor || description || '').trim()
  if (raw.length < 4) return null
  const normalized = stripAccents(raw.toLowerCase()).replace(/[^a-z0-9\s]/gi, '').trim()
  if (normalized.length < 4) return null
  const words = normalized.split(/\s+/).filter(w => w.length >= 4 && !SRV_GENERIC_TERMS.has(w) && !/^[0-9]+$/.test(w))
  if (words.length === 0) return null
  const result = words.slice(0, 3).join(' ')
  return isValidLearnableKeyword(result) ? result : null
}

/**
 * Server-side learner: persists tipo_aprendido in classification_rules.
 *
 * Delegates to shared helper `learnTypeCorrection` which:
 *   - increments correction_count (no longer resets to 1)
 *   - appends to correction_history (last 5 entries)
 *   - extracts keyword via the canonical `extractKeyword` (parity with web UI)
 */
async function learnTypeCorrectionSql(
  supabase: any,
  fornecedor: string | null | undefined,
  description: string | null | undefined,
  newTipo: 'pagar' | 'receber',
  orgId: string,
  userId: string,
  categoria?: string | null,
  subcategoria?: string | null,
): Promise<void> {
  const result = await learnTypeCorrectionShared(
    supabase, fornecedor, description, newTipo, orgId, userId, categoria, subcategoria,
    'whatsapp_type_flip',
  )
  if (result.ok && result.keyword) {
    console.log(`📚 learnTypeCorrectionSql: "${result.keyword}" → ${newTipo}`)
  }
}

// ─── [NEW] Execute undo_last_entry — cancel most recent entry (or full batch) from phone ──────

async function executeUndoLastEntry(
  supabase: any,
  phone: string,
  orgId: string
): Promise<{ success: boolean; cancelled_amount?: number; cancelled_description?: string; cancelled_type?: string; message: string; batch_cancelled?: number }> {
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()

  // Find last assistant message with a transaction_id in metadata
  const { data: convData } = await supabase
    .from('whatsapp_conversations')
    .select('metadata, created_at')
    .eq('phone', phone)
    .eq('organization_id', orgId)
    .eq('role', 'assistant')
    .gte('created_at', thirtyMinsAgo)
    .not('metadata->transaction_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)

  if (!convData || convData.length === 0) {
    console.log('❌ undo_last_entry: no recent transaction found for phone', phone)
    return { success: false, message: getRandomError('edit_window_expired') }
  }

  const meta = convData[0].metadata
  const transactionId = meta?.transaction_id
  const txType = meta?.type || 'expense'

  if (!transactionId) {
    return { success: false, message: getRandomError('not_found_edit') }
  }

  // ─── BATCH CANCELLATION: if batch_ids exist, cancel ALL items ───
  const batchIds: string[] = meta?.batch_ids || []
  const batchTxIds: string[] = meta?.batch_tx_ids || []
  const batchDescriptions: string[] = meta?.batch_descriptions || []

  if (batchIds.length > 1) {
    console.log(`🔄 undo_last_entry: BATCH cancellation — ${batchIds.length} items`)
    let cancelledCount = 0
    const cancelledItems: string[] = []

    for (let i = 0; i < batchIds.length; i++) {
      const cpId = batchIds[i]
      const desc = batchDescriptions[i] || `Item ${i + 1}`

      // Cancel the main record
      const { data: cpData } = await supabase
        .from('contas_pagar')
        .select('valor, descricao, recurrence_group_id')
        .eq('id', cpId)
        .eq('organization_id', orgId)
        .maybeSingle()

      if (cpData) {
        await supabase
          .from('contas_pagar')
          .update({ status: 'cancelado', updated_at: new Date().toISOString() })
          .eq('id', cpId)
          .eq('organization_id', orgId)
        
        // Note: group cancellation removed — only the specific item is cancelled

        const valorFmt = Number(cpData.valor).toFixed(2).replace('.', ',')
        cancelledItems.push(`${i + 1}. ${cpData.descricao} R$${valorFmt}`)
        cancelledCount++
      }
    }

    // Cancel corresponding transactions
    if (batchTxIds.length > 0) {
      await supabase
        .from('transactions')
        .update({ status: 'rejected', rejection_reason: 'Cancelado pelo usuário via WhatsApp (lote)', updated_at: new Date().toISOString() })
        .in('id', batchTxIds)
        .eq('organization_id', orgId)
      console.log(`✅ Rejected ${batchTxIds.length} transactions`)
    }

    if (cancelledCount === 0) {
      return { success: false, message: getRandomError('db_error') }
    }

    const listText = cancelledItems.join('\n')
    return {
      success: true,
      cancelled_amount: 0,
      cancelled_description: `Lote de ${cancelledCount} itens`,
      cancelled_type: txType,
      batch_cancelled: cancelledCount,
      message: `Cancelei ${cancelledCount} lançamentos + parcelas futuras:\n${listText}\n\nDeseja registrar novamente?`
    }
  }

  // ─── SINGLE CANCELLATION (original logic) ───
  console.log(`🔄 undo_last_entry: cancelling single ${txType} transaction ${transactionId}`)

  let cancelledAmount = 0
  let cancelledDescription = ''

  // Use the correct table-specific ID when available
  let contasPagarId = meta?.contas_pagar_id || null
  let contasReceberId = meta?.contas_receber_id || null

  // Fallback: if specific ID is missing, search by org + amount + recent time
  if (txType === 'expense' && !contasPagarId && transactionId) {
    const { data: txData } = await supabase.from('transactions').select('amount, description').eq('id', transactionId).eq('organization_id', orgId).maybeSingle()
    if (txData) {
      const { data: cpMatch } = await supabase
        .from('contas_pagar')
        .select('id, valor, descricao')
        .eq('organization_id', orgId)
        .eq('valor', txData.amount)
        .gte('created_at', thirtyMinsAgo)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (cpMatch) {
        contasPagarId = cpMatch.id
        console.log(`🔍 undo fallback: found contas_pagar ${cpMatch.id} by amount ${txData.amount}`)
      }
    }
  }
  if (txType === 'income' && !contasReceberId && transactionId) {
    const { data: txData } = await supabase.from('transactions').select('amount, description').eq('id', transactionId).eq('organization_id', orgId).maybeSingle()
    if (txData) {
      const { data: crMatch } = await supabase
        .from('contas_receber')
        .select('id, valor, descricao')
        .eq('organization_id', orgId)
        .eq('valor', txData.amount)
        .gte('created_at', thirtyMinsAgo)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (crMatch) {
        contasReceberId = crMatch.id
        console.log(`🔍 undo fallback: found contas_receber ${crMatch.id} by amount ${txData.amount}`)
      }
    }
  }

  if (txType === 'income') {
    if (!contasReceberId) {
      console.log('❌ undo_last_entry: contas_receber ID not found even after fallback')
      return { success: false, message: getRandomError('not_found_edit') }
    }
    const { data: crData } = await supabase
      .from('contas_receber')
      .select('valor, descricao')
      .eq('id', contasReceberId)
      .eq('organization_id', orgId)
      .maybeSingle()

    if (crData) {
      cancelledAmount = crData.valor
      cancelledDescription = crData.descricao
      await supabase
        .from('contas_receber')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', contasReceberId)
        .eq('organization_id', orgId)
      console.log(`✅ contas_receber ${contasReceberId} → cancelado`)
    }
  } else {
    if (!contasPagarId) {
      console.log('❌ undo_last_entry: contas_pagar ID not found even after fallback')
      return { success: false, message: getRandomError('not_found_edit') }
    }
    const { data: cpData } = await supabase
      .from('contas_pagar')
      .select('valor, descricao, recurrence_group_id')
      .eq('id', contasPagarId)
      .eq('organization_id', orgId)
      .maybeSingle()

    if (cpData) {
      cancelledAmount = cpData.valor
      cancelledDescription = cpData.descricao
      await supabase
        .from('contas_pagar')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', contasPagarId)
        .eq('organization_id', orgId)
      console.log(`✅ contas_pagar ${contasPagarId} → cancelado`)

      // Note: group cancellation removed — only the specific item is cancelled
    }

    if (transactionId) {
      await supabase
        .from('transactions')
        .update({ status: 'rejected', rejection_reason: 'Cancelado pelo usuário via WhatsApp', updated_at: new Date().toISOString() })
        .eq('id', transactionId)
        .eq('organization_id', orgId)
      console.log(`✅ transactions ${transactionId} → rejected`)
    }
  }

  if (cancelledAmount === 0) {
    console.log('❌ undo_last_entry: record found but cancelledAmount is 0 — something went wrong')
    return { success: false, message: getRandomError('db_error') }
  }

  // ─── INVALIDATE auto-rules: cancellation is a strong signal the auto-classification was wrong
  if (cancelledDescription && orgId) {
    try {
      const ruleTipo = txType === 'income' ? 'receber' : 'pagar'
      const descLower = String(cancelledDescription).toLowerCase()
      const { data: candidateRules } = await supabase.from('classification_rules')
        .select('id, keyword, source')
        .eq('organization_id', orgId)
        .eq('tipo', ruleTipo)
        .in('source', ['auto', 'whatsapp_correction'])
      const toDelete: string[] = []
      for (const r of (candidateRules || []) as any[]) {
        const kw = (r.keyword || '').toLowerCase()
        if (kw && descLower.includes(kw)) toDelete.push(r.id)
      }
      if (toDelete.length > 0) {
        await supabase.from('classification_rules').delete().in('id', toDelete)
        console.log(`🧹 Invalidated ${toDelete.length} auto-rule(s) after user cancelled entry`)
      }
    } catch (e) {
      console.warn('🧹 undo: rule cleanup failed (non-fatal):', e instanceof Error ? e.message : e)
    }
  }

  const valorFormatado = cancelledAmount.toFixed(2).replace('.', ',')
  return {
    success: true,
    cancelled_amount: cancelledAmount,
    cancelled_description: cancelledDescription,
    cancelled_type: txType,
    message: `Cancelei o lançamento de R$${valorFormatado} (${cancelledDescription}). Me diz o que eu deveria ter registrado no lugar!`
  }
}

// ─── [NEW] Execute correct_last_type — flip income↔expense on most recent entry ──────
//
// Triggered when the user explicitly says "é receita" / "é despesa" / "muda pra receita"
// after a wrong-type registration. Cancels the wrong-table record, recreates on the
// correct table with same value/category/description, and learns the type via
// learnTypeCorrectionSql so the next message respects the correction.

async function executeCorrectLastType(
  supabase: any,
  phone: string,
  orgId: string,
  userId: string,
  newType: 'income' | 'expense',
): Promise<{ success: boolean; message: string; new_transaction_id?: string }> {
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()

  // Find last assistant message with a transaction_id
  const { data: convData } = await supabase
    .from('whatsapp_conversations')
    .select('metadata, created_at')
    .eq('phone', phone)
    .eq('organization_id', orgId)
    .eq('role', 'assistant')
    .gte('created_at', thirtyMinsAgo)
    .not('metadata->transaction_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)

  if (!convData || convData.length === 0) {
    return { success: false, message: getRandomError('edit_window_expired') }
  }

  const meta = convData[0].metadata || {}
  const txType = meta?.type || 'expense'
  const currentIsIncome = txType === 'income'
  const targetIsIncome = newType === 'income'

  // Already correct — no-op
  if (currentIsIncome === targetIsIncome) {
    const lbl = targetIsIncome ? 'receita' : 'despesa'
    return { success: true, message: `Esse lançamento já está como *${lbl}*. Nada a ajustar.` }
  }

  const transactionId = meta?.transaction_id
  const contasPagarId = meta?.contas_pagar_id || null
  const contasReceberId = meta?.contas_receber_id || null

  // Fetch existing record from the WRONG table
  let valor = 0
  let descricao = ''
  let categoria = 'outros'
  let subcategoria: string | null = null
  let dataRef = todayBRT()
  let fornecedor: string | null = null
  let apelido: string | null = null

  if (currentIsIncome && contasReceberId) {
    const { data: cr } = await supabase
      .from('contas_receber')
      .select('valor, descricao, categoria, subcategoria, data_vencimento')
      .eq('id', contasReceberId)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (cr) {
      valor = cr.valor; descricao = cr.descricao; categoria = cr.categoria || 'outros'
      subcategoria = cr.subcategoria; dataRef = cr.data_vencimento || dataRef
    }
  } else if (!currentIsIncome && contasPagarId) {
    const { data: cp } = await supabase
      .from('contas_pagar')
      .select('valor, descricao, categoria, subcategoria, data_vencimento, fornecedor, apelido')
      .eq('id', contasPagarId)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (cp) {
      valor = cp.valor; descricao = cp.descricao; categoria = cp.categoria || 'outros'
      subcategoria = cp.subcategoria; dataRef = cp.data_vencimento || dataRef
      fornecedor = cp.fornecedor || null; apelido = cp.apelido || null
    }
  }

  if (valor <= 0) {
    return { success: false, message: getRandomError('db_error') }
  }

  // Adjust category if it conflicts with the new type
  const categoryType = FALLBACK_CATEGORY_TYPES[categoria]
  if (targetIsIncome && categoryType === 'pagar') {
    categoria = 'outros_receita'
    subcategoria = null
  } else if (!targetIsIncome && categoryType === 'receber') {
    categoria = 'outros'
    subcategoria = null
  }

  // 1) Cancel the wrong-table record
  if (currentIsIncome && contasReceberId) {
    await supabase.from('contas_receber')
      .update({ status: 'cancelado', updated_at: new Date().toISOString() })
      .eq('id', contasReceberId).eq('organization_id', orgId)
  } else if (!currentIsIncome && contasPagarId) {
    await supabase.from('contas_pagar')
      .update({ status: 'cancelado', updated_at: new Date().toISOString() })
      .eq('id', contasPagarId).eq('organization_id', orgId)
  }
  if (transactionId) {
    await supabase.from('transactions')
      .update({ status: 'rejected', rejection_reason: 'Tipo corrigido pelo usuário via WhatsApp', updated_at: new Date().toISOString() })
      .eq('id', transactionId).eq('organization_id', orgId)
  }

  // 2) Audit transactions row PRIMEIRO (precisa do id pra carimbar em contas_*)
  let newTxId: string | null = null
  const { data: tx } = await supabase.from('transactions').insert({
    user_id: userId,
    organization_id: orgId,
    type: targetIsIncome ? 'income' : 'expense',
    amount: valor,
    description: descricao || categoria,
    category: categoria,
    source: 'whatsapp',
    status: 'approved',
    approved_at: new Date().toISOString(),
    approved_by: userId,
  }).select('id').maybeSingle()
  if (tx) newTxId = tx.id

  // 3) Recreate on the CORRECT table — carimba origin_transaction_id se a tx foi criada
  let newRecordId: string | null = null
  if (targetIsIncome) {
    const { data: inserted, error: insErr } = await supabase.from('contas_receber').insert({
      user_id: userId,
      organization_id: orgId,
      descricao,
      valor,
      categoria,
      subcategoria,
      data_vencimento: dataRef,
      data_recebimento: dataRef,
      status: 'recebido',
      classification_source: 'whatsapp',
      ...(newTxId ? { origin_transaction_id: newTxId } : {}),
    }).select('id').maybeSingle()
    if (insErr || !inserted) {
      return { success: false, message: getRandomError('db_error') }
    }
    newRecordId = inserted.id
  } else {
    const { data: inserted, error: insErr } = await supabase.from('contas_pagar').insert({
      user_id: userId,
      organization_id: orgId,
      descricao,
      valor,
      categoria,
      subcategoria,
      data_vencimento: dataRef,
      data_compra: dataRef,
      data_pagamento: dataRef,
      status: 'pago',
      fornecedor,
      apelido,
      classification_source: 'whatsapp',
      ...(newTxId ? { origin_transaction_id: newTxId } : {}),
    }).select('id').maybeSingle()
    if (insErr || !inserted) {
      return { success: false, message: getRandomError('db_error') }
    }
    newRecordId = inserted.id
  }

  // 4) LEARN the correction so future messages respect the type
  await learnTypeCorrectionSql(
    supabase,
    fornecedor,
    descricao,
    targetIsIncome ? 'receber' : 'pagar',
    orgId,
    userId,
    categoria,
    subcategoria,
  )

  const valorFmt = Number(valor).toFixed(2).replace('.', ',')
  const tipoEmoji = targetIsIncome ? '💰' : '💸'
  const tipoLabel = targetIsIncome ? 'receita' : 'despesa'
  const catLabel = displayCategory(categoria)
  const learnedKw = extractKeywordSrv(fornecedor, descricao)
  const learnSuffix = learnedKw ? `\n\n📚 Aprendi que *"${learnedKw}"* é ${tipoLabel} pra próximas vezes!` : ''
  return {
    success: true,
    new_transaction_id: newTxId || newRecordId || undefined,
    message: `${tipoEmoji} Corrigido! Agora R$${valorFmt} está como *${tipoLabel}* em *${catLabel}*.${learnSuffix}`,
  }
}

// ─── Execute cancel_specific — cancel specific items from a batch by index ──────

async function executeCancelSpecific(
  supabase: any,
  phone: string,
  orgId: string,
  indices: number[]
): Promise<{ success: boolean; message: string; cancelled_count?: number }> {
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()

  const { data: convData } = await supabase
    .from('whatsapp_conversations')
    .select('metadata, created_at')
    .eq('phone', phone)
    .eq('organization_id', orgId)
    .eq('role', 'assistant')
    .gte('created_at', thirtyMinsAgo)
    .not('metadata->batch_ids', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)

  if (!convData || convData.length === 0) {
    return { success: false, message: getRandomError('edit_window_expired') }
  }

  const meta = convData[0].metadata
  const batchIds: string[] = meta?.batch_ids || []
  const batchTxIds: string[] = meta?.batch_tx_ids || []
  const batchDescriptions: string[] = meta?.batch_descriptions || []

  if (batchIds.length === 0) {
    return { success: false, message: 'Não encontrei lote no último registro. Pode me dizer o que quer cancelar?' }
  }

  const cancelledItems: string[] = []
  let cancelledCount = 0

  for (const idx of indices) {
    const arrayIdx = idx - 1 // user uses 1-based
    if (arrayIdx < 0 || arrayIdx >= batchIds.length) {
      console.log(`⚠️ cancel_specific: index ${idx} out of range (batch has ${batchIds.length} items)`)
      continue
    }

    const cpId = batchIds[arrayIdx]
    const { data: cpData } = await supabase
      .from('contas_pagar')
      .select('valor, descricao, recurrence_group_id')
      .eq('id', cpId)
      .eq('organization_id', orgId)
      .maybeSingle()

    if (cpData) {
      await supabase
        .from('contas_pagar')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', cpId)
        .eq('organization_id', orgId)

      // Note: group cancellation removed — only the specific item is cancelled

      const valorFmt = Number(cpData.valor).toFixed(2).replace('.', ',')
      cancelledItems.push(`${idx}. ${cpData.descricao} R$${valorFmt}`)
      cancelledCount++
    }

    // Cancel corresponding transaction
    if (batchTxIds[arrayIdx]) {
      await supabase
        .from('transactions')
        .update({ status: 'rejected', rejection_reason: 'Cancelado pelo usuário via WhatsApp (seletivo)', updated_at: new Date().toISOString() })
        .eq('id', batchTxIds[arrayIdx])
        .eq('organization_id', orgId)
    }
  }

  if (cancelledCount === 0) {
    return { success: false, message: 'Não consegui cancelar os itens indicados. Pode me dizer de novo quais são?' }
  }

  const listText = cancelledItems.join('\n')
  return {
    success: true,
    cancelled_count: cancelledCount,
    message: `Cancelei ${cancelledCount} item(ns):\n${listText}\n\nOs demais lançamentos foram mantidos. ✅`
  }
}

// ─── Execute edit_last_entry — update value/category/description without canceling ──

export async function executeEditLastEntry(
  supabase: any,
  phone: string,
  orgId: string,
  updates: {
    amount?: number;
    category?: string;
    subcategory?: string;
    description?: string;
    target_billing_month?: string;
    /** Fix 56.34 — swap do cartão. Nome solto (resolvido via resolveCardFromText) ou id direto. */
    credit_card_name?: string;
    credit_card_id?: string;
    /** Ajuste de vencimento/data em linguagem natural ou YYYY-MM-DD. */
    due_date?: string;
  },
  preloadedCustomCats?: string[],
  preloadedCustomSubs?: Array<{categoria: string, nome: string}>,
  /**
   * Fix 56.5b — STATE-FIRST override.
   * Quando o caller já sabe exatamente qual lançamento é o ativo
   * (ex: short-circuit de edição contextual lê `whatsapp_conversation_state`),
   * passa `target` direto e pula a busca por metadata do histórico —
   * que pode falhar se recibos antigos não persistiram `transaction_id`.
   */
  target?: { id: string; table: 'contas_pagar' | 'contas_receber' } | null,

): Promise<{ success: boolean; message: string; edited_id?: string; table?: 'contas_pagar' | 'contas_receber'; description?: string; amount?: number; failure_kind?: 'empty_update' | 'noop' | 'not_found' | 'db_error' }> {
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()

  let transactionId: string | null = null
  let txType: 'expense' | 'income' = 'expense'
  let tableId: string | null = null

  // ─── State-first path (Fix 56.5b) ───
  if (target?.id && target?.table) {
    tableId = target.id
    txType = target.table === 'contas_receber' ? 'income' : 'expense'
    // Try to recover transaction_id pra manter o espelho de transactions sync.
    try {
      const { data: row } = await supabase
        .from(target.table)
        .select('origin_transaction_id')
        .eq('id', target.id)
        .eq('organization_id', orgId)
        .maybeSingle()
      transactionId = row?.origin_transaction_id ?? null
    } catch (_) { /* não-fatal */ }
    console.log(`✏️ edit_last_entry: STATE-FIRST target table=${target.table} id=${target.id} txId=${transactionId}`)
  } else {
    // ─── Legacy path: localizar pelo histórico de mensagens ───
    const { data: convData } = await supabase
      .from('whatsapp_conversations')
      .select('metadata, created_at')
      .eq('phone', phone)
      .eq('organization_id', orgId)
      .eq('role', 'assistant')
      .gte('created_at', thirtyMinsAgo)
      .not('metadata->transaction_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)

    if (!convData || convData.length === 0) {
      return { success: false, message: getRandomError('edit_window_expired') }
    }

    const meta = convData[0].metadata
    transactionId = meta?.transaction_id
    txType = meta?.type || 'expense'
    tableId = txType === 'income' ? (meta?.contas_receber_id || null) : (meta?.contas_pagar_id || null)

    // Fallback: if specific ID is missing, search by org + amount + recent time
    if (!tableId && transactionId) {
      const { data: txData } = await supabase.from('transactions').select('amount, description').eq('id', transactionId).eq('organization_id', orgId).maybeSingle()
      if (txData) {
        const fallbackTable = txType === 'income' ? 'contas_receber' : 'contas_pagar'
        const { data: match } = await supabase
          .from(fallbackTable)
          .select('id')
          .eq('organization_id', orgId)
          .eq('valor', txData.amount)
          .gte('created_at', thirtyMinsAgo)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (match) {
          tableId = match.id
          console.log(`🔍 edit fallback: found ${fallbackTable} ${match.id} by amount ${txData.amount}`)
        }
      }
    }
  }

  if (!tableId) {
    return { success: false, message: getRandomError('not_found_edit') }
  }

  console.log(`✏️ edit_last_entry: editing ${txType} tableId=${tableId} txId=${transactionId}, updates=${JSON.stringify(updates)}`)

  // Use pre-loaded custom categories if available, otherwise fetch (fallback for direct calls)
  let orgCustomCatNames: string[] = preloadedCustomCats || []
  let orgCustomSubs: Array<{categoria: string, nome: string}> = preloadedCustomSubs || []
  if (!preloadedCustomCats || !preloadedCustomSubs) {
    try {
      const { data: orgCats } = await supabase
        .from('categorias')
        .select('nome')
        .eq('organization_id', orgId)
      orgCustomCatNames = (orgCats || []).map((c: any) => c.nome)

      const { data: orgSubData } = await supabase
        .from('subcategorias')
        .select('categoria, nome')
        .eq('organization_id', orgId)
      orgCustomSubs = (orgSubData || []) as Array<{categoria: string, nome: string}>
    } catch (e) {
      console.warn('⚠️ Failed to fetch org custom categories for edit:', e)
    }
  }

  let editCategoryFellBack = false
  let editOriginalCategory = ''
  let editAliasSuggestion: string | null = null  // Fix 60: slug nativo sugerido
  if (updates.category) {
    editOriginalCategory = updates.category
    updates.category = normalizeCategory(updates.category, orgCustomCatNames)
    if (updates.category === 'outros' && editOriginalCategory.toLowerCase().trim() !== 'outros') {
      // Fix 60 — antes de mostrar dump confuso, tenta resolver via léxico semântico.
      const nativeSlugs = new Set([
        ...Object.keys(_runtimeDisplayLabels),
        ...orgCustomCatNames,
      ])
      const aliased = resolveCategoryAlias(editOriginalCategory, nativeSlugs)
      if (aliased) {
        console.log(`[fix60_category_alias_resolved] "${editOriginalCategory}" → ${aliased.slug} (alias=${aliased.matched_alias})`)
        updates.category = aliased.slug
        // Se ainda não veio subcategory, usa o termo do usuário como subcategoria livre.
        if (!updates.subcategory) {
          updates.subcategory = editOriginalCategory.trim()
        }
      } else {
        editCategoryFellBack = true
        // Guarda label da sugestão mais provável (primeira nativa não-Outros), opcional.
        editAliasSuggestion = null
      }
    }
  }
  const updateFields: any = { updated_at: new Date().toISOString() }
  if (updates.amount !== undefined && updates.amount > 0) updateFields.valor = updates.amount
  if (updates.description) {
    updateFields.descricao = updates.description
    if (txType === 'expense') updateFields.fornecedor = updates.description
  }
  if (updates.due_date) {
    const parsedDue = parseFreeDateForEdit(updates.due_date)
    if (!parsedDue) {
      return { success: false, message: '_Não consegui entender essa data. Pode mandar como "vence dia 25" ou "vence 25/07"._' }
    }
    updateFields.data_vencimento = parsedDue
  }

  const table = txType === 'income' ? 'contas_receber' : 'contas_pagar'

  // Guard defensivo: receita não tem cartão/fatura — bloqueia chaves inválidas
  // antes que cheguem no UPDATE (evita PostgREST quebrar a query inteira).
  if (txType === 'income' && (updates.target_billing_month || updates.credit_card_name || updates.credit_card_id)) {
    return { success: false, message: '_Receita não tem cartão ou fatura pra mover. Me diz o que ajustar (valor, categoria ou data de recebimento)._' }
  }

  // contas_receber NÃO tem credit_card_id/billing_month/data_compra; selecionar
  // essas colunas faz PostgREST devolver erro → maybeSingle vira data=null →
  // o usuário recebia "cancelado ou removido" falsamente em edições de receita.
  const selectCols = table === 'contas_pagar'
    ? 'user_id, valor, descricao, categoria, subcategoria, credit_card_id, billing_month, data_vencimento, data_compra'
    : 'user_id, valor, descricao, categoria, subcategoria, data_vencimento'

  const { data: currentData, error: currentErr } = await supabase
    .from(table)
    .select(selectCols)
    .eq('id', tableId)
    .eq('organization_id', orgId)
    .maybeSingle()

  if (currentErr) {
    console.warn('[edit_last_entry_currentdata_query_failed]', JSON.stringify({
      table, tableId, orgId, message: (currentErr as any)?.message,
    }))
    return { success: false, message: '_Tive um problema técnico ao buscar esse lançamento. Tenta de novo em alguns segundos._' }
  }
  if (!currentData) {
    console.info('[edit_last_entry_not_found]', JSON.stringify({ table, tableId, orgId }))
    return { success: false, message: 'Esse lançamento já foi cancelado ou removido. Quer registrar de novo?' }
  }

  // Categoria pedida que não existe no catálogo da org NÃO vira 'outros' em
  // silêncio — e também não chama outro modelo pra adivinhar (o
  // `correctionInterpreter` foi removido em 12/08/2026: era segunda opinião
  // sobre uma decisão que já é do modelo da passada única). Aqui a Axia
  // pergunta, com o termo que a pessoa escreveu, e mantém o lançamento intacto.
  if (editCategoryFellBack) {
    console.info('[edit_last_entry_category_not_in_catalog]', JSON.stringify({
      original: editOriginalCategory,
      orgId,
      tipo: txType,
    }))
    return {
      success: false,
      message: `Não achei "*${editOriginalCategory}*" nas suas categorias. Me diz uma que você já usa que eu ajusto na hora — ou cria essa nova lá em Categorias no app. 🧡`,
    }
  }


  const resolveSubForCategory = async (categorySlug: string, sub: string | null | undefined): Promise<string | null> => {
    const wantedCatalog = normalizeCatalogText(sub)
    const wantedSlug = normalizeSlugText(sub)
    if (!categorySlug || (!wantedCatalog && !wantedSlug)) return null
    try {
      const { data } = await supabase.rpc('get_subcategories_for_org', {
        p_org_id: orgId,
        p_categoria_slug: categorySlug,
      })
      for (const row of data || []) {
        const slug = String(row?.slug ?? '').trim()
        const nome = String(row?.nome ?? '').trim()
        if (normalizeSlugText(slug) === wantedSlug || normalizeSlugText(nome) === wantedSlug || normalizeCatalogText(nome) === wantedCatalog) {
          return slug || normalizeSlugText(nome)
        }
      }
    } catch (e) {
      console.warn('[edit_l1_l2_sub_lookup_failed]', (e as Error).message)
    }
    return normalizeSubcategory(sub, categorySlug, orgCustomSubs)
  }

  const resolveParentForSub = async (sub: string | null | undefined): Promise<{ category: string; subcategory: string } | null> => {
    const wantedCatalog = normalizeCatalogText(sub)
    const wantedSlug = normalizeSlugText(sub)
    if (!wantedCatalog && !wantedSlug) return null
    try {
      const { data } = await supabase.rpc('get_subcategories_for_org', { p_org_id: orgId })
      const matches: Array<{ category: string; subcategory: string }> = []
      for (const row of data || []) {
        const slug = String(row?.slug ?? '').trim()
        const nome = String(row?.nome ?? '').trim()
        const category = String(row?.categoria ?? '').trim()
        if (!category) continue
        if (normalizeSlugText(slug) === wantedSlug || normalizeSlugText(nome) === wantedSlug || normalizeCatalogText(nome) === wantedCatalog) {
          const pair = { category, subcategory: slug || normalizeSlugText(nome) }
          if (!matches.some((m) => m.category === pair.category && m.subcategory === pair.subcategory)) matches.push(pair)
        }
      }
      return matches.length === 1 ? matches[0] : null
    } catch (e) {
      console.warn('[edit_l1_l2_parent_lookup_failed]', (e as Error).message)
      return null
    }
  }

  // ─── Fix 56.38 — L1/L2 impossible guard ──────────────────────────────────
  // Se o usuário manda um token curto e a IA resolve uma subcategoria que tem
  // pai único no catálogo (ex.: "Laser" → Lazer › Streaming), nunca gravamos
  // apenas a L2 em cima de uma L1 antiga/genérica como Outros. Promove o par
  // completo antes do UPDATE e antes do render do diff.
  if (!updates.category && updates.subcategory) {
    const parent = await resolveParentForSub(updates.subcategory)
    const currentCategory = String(currentData.categoria ?? '').trim()
    if (parent && parent.category && parent.category !== currentCategory) {
      console.log(`[edit_l1_l2_parent_promoted] ${currentCategory || '—'}/${updates.subcategory} → ${parent.category}/${parent.subcategory}`)
      updates.category = parent.category
      updates.subcategory = parent.subcategory
    }
  }

  // ─── Fix 56.36.2 — coerência L1↔L2 no executor compartilhado ─────────────
  if (updates.category && updates.subcategory) {
    const canonicalSub = await resolveSubForCategory(updates.category, updates.subcategory)
    if (canonicalSub) {
      updates.subcategory = canonicalSub
    } else {
      const parent = await resolveParentForSub(updates.subcategory)
      if (parent) {
        console.log(`[edit_l1_l2_parent_derived] ${updates.category}/${updates.subcategory} → ${parent.category}/${parent.subcategory}`)
        updates.category = parent.category
        updates.subcategory = parent.subcategory
      } else {
        return { success: false, message: `_Achei a categoria *${displayCategory(updates.category)}*, mas não encontrei essa subcategoria dentro dela. Me manda uma subcategoria válida ou só a categoria._` }
      }
    }
  }

  if (updates.category && !updates.subcategory) {
    const currentSub = String(currentData.subcategoria ?? '').trim()
    const compatibleSub = currentSub ? await resolveSubForCategory(updates.category, currentSub) : null
    if (compatibleSub) {
      updates.subcategory = compatibleSub
    } else {
      try {
        const { autoResolveSubcategory } = await import('../_shared/whatsapp/subcategoryAutoResolve.ts')
        const auto = await autoResolveSubcategory(supabase, orgId, {
          description: String(currentData.descricao ?? updates.description ?? '').trim(),
          categorySlug: updates.category,
          aiSubcategory: null,
        })
        if (auto.subcategorySlug && auto.confidence >= 0.7) {
          updates.subcategory = auto.subcategorySlug
          console.log(`[edit_l1_l2_cascade_resolved] ${updates.category} › ${updates.subcategory} (${auto.source}/${auto.confidence})`)
        } else {
          const generic = await resolveSubForCategory(updates.category, 'sem_categoria_especifica')
          ;(updates as any).subcategory = generic ?? null
          console.log(`[edit_l1_l2_cascade_no_match] category=${updates.category} fallback=${generic ?? 'null'}`)
        }
      } catch (e) {
        console.warn('[edit_l1_l2_cascade_failed]', (e as Error).message)
        const generic = await resolveSubForCategory(updates.category, 'sem_categoria_especifica')
        ;(updates as any).subcategory = generic ?? null
      }
    }
  }

  if (updates.category) updateFields.categoria = updates.category
  if (updates.subcategory !== undefined) updateFields.subcategoria = updates.subcategory

  // Handle billing month move (e.g. "joga na fatura de maio")
  if (updates.target_billing_month && /^\d{4}-\d{2}$/.test(updates.target_billing_month) && currentData?.credit_card_id) {
    updateFields.billing_month = updates.target_billing_month
    const { data: cardData } = await supabase
      .from('credit_cards')
      .select('due_day')
      .eq('id', currentData.credit_card_id)
      .maybeSingle()
    if (cardData?.due_day) {
      const [y, m] = updates.target_billing_month.split('-').map(Number)
      const lastDay = new Date(y, m, 0).getDate()
      const day = Math.min(cardData.due_day, lastDay)
      updateFields.data_vencimento = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
  }


  // ─── Fix 56.34 — Card swap (credit_card_name / credit_card_id) ─────────
  // Suporta "Esse lançamento é no cartão Digio, você deve ajustar!" →
  // resolve nome do cartão, troca credit_card_id e recalcula billing_month/data_vencimento
  // pela due_day do novo cartão. Despesas (contas_pagar) apenas.
  let cardSwapFrom: string | null = null
  let cardSwapTo: { id: string; name: string } | null = null
  if ((updates.credit_card_name || updates.credit_card_id) && txType === 'expense') {
    try {
      let targetCard: { id: string; name: string; due_day: number; closing_day: number } | null = null

      if (updates.credit_card_id) {
        const { data: byId } = await supabase
          .from('credit_cards')
          .select('id, name, due_day, closing_day, is_active')
          .eq('id', updates.credit_card_id)
          .eq('organization_id', orgId)
          .maybeSingle()
        if (byId?.is_active) targetCard = byId as any
      }

      if (!targetCard && updates.credit_card_name) {
        const { getOrgCards, resolveCardFromText } = await import('../_shared/whatsapp/orgCards.ts')
        const orgCards = await getOrgCards(supabase, orgId)
        if (orgCards.length === 0) {
          return { success: false, message: '_Você não tem cartões cadastrados ainda. Adiciona um em **Cartões** no app que eu já passo a entender._' }
        }
        const match = resolveCardFromText(updates.credit_card_name, orgCards)
        if (match.card) {
          const { data: full } = await supabase
            .from('credit_cards')
            .select('id, name, due_day, closing_day')
            .eq('id', match.card.id)
            .maybeSingle()
          if (full) targetCard = full as any
        } else if (match.reason === 'by_issuer_ambiguous' && match.candidates && match.candidates.length >= 2) {
          const opts = match.candidates.slice(0, 3).map((c) => `_${c.name}_${c.last_four_digits ? ` (final ${c.last_four_digits})` : ''}`).join(' ou ')
          return { success: false, message: `Tenho mais de um cartão parecido com *${updates.credit_card_name}*: ${opts}. Qual deles? 💳` }
        } else {
          const list = orgCards.slice(0, 5).map((c) => `_${c.name}_`).join(', ')
          return { success: false, message: `Não achei nenhum cartão chamado *${updates.credit_card_name}*. Tenho: ${list}. Qual desses? 💳` }
        }
      }

      if (targetCard) {
        // Mesmo cartão? não faz nada (mas ainda assim conta como "ação" pra evitar empty-update)
        if (currentData.credit_card_id !== targetCard.id) {
          updateFields.credit_card_id = targetCard.id
          cardSwapFrom = currentData.credit_card_id
          cardSwapTo = { id: targetCard.id, name: targetCard.name }

          // Recalcula billing_month + data_vencimento usando data_compra (ou hoje) e closing/due_day do novo cartão.
          // Estratégia simples: se a compra é depois do fechamento, joga pra fatura do mês seguinte.
          const purchaseStr = (currentData.data_compra ?? currentData.data_vencimento ?? null) as string | null
          const purchase = purchaseStr ? new Date(purchaseStr + 'T12:00:00') : new Date()
          const closingDay = Number(targetCard.closing_day) || 1
          const dueDay = Number(targetCard.due_day) || 10
          const pYear = purchase.getFullYear()
          const pMonth = purchase.getMonth() + 1 // 1-12
          const pDay = purchase.getDate()
          // Se a compra é APÓS o dia de fechamento, vai pra fatura do mês +1
          let billY = pYear
          let billM = pMonth + (pDay > closingDay ? 1 : 0)
          if (billM > 12) { billM = 1; billY += 1 }
          const billingMonth = `${billY}-${String(billM).padStart(2, '0')}`
          const lastDay = new Date(billY, billM, 0).getDate()
          const day = Math.min(dueDay, lastDay)
          updateFields.billing_month = billingMonth
          updateFields.data_vencimento = `${billY}-${String(billM).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        }
      }
    } catch (e) {
      console.warn('[edit_last_entry_card_swap_exception]', (e as Error).message)
      // Não bloqueia o resto da edição — mas se card era a ÚNICA mudança, o guard abaixo pega.
    }
  }

  // ─── Fix 56.34 — Guard: nunca salvar update vazio (só updated_at) ───────
  // Sem este guard, o catálogo pode mapear um field_id que o executor não
  // suporta e o usuário vê "✅ atualizado" sem nada ter mudado.
  const meaningfulKeys = Object.keys(updateFields).filter((k) => k !== 'updated_at')
  if (meaningfulKeys.length === 0) {
    console.warn('[edit_last_entry_empty_update_guard]', JSON.stringify({
      phone, tableId, requested_keys: Object.keys(updates),
    }))
    return { success: false, failure_kind: 'empty_update', message: '_Não captei o que mudar nesse lançamento. Pode dizer assim: "muda categoria pra alimentação", "valor pra 50" ou "põe no cartão Nubank"._' }
  }

  // ─── Etapa 1 (plano 29/07/2026) — Guard de no-op por VALOR ──────────────
  // O guard acima só barra update vazio. Este barra update que existe mas
  // não muda nada (ex: "Comissão Fabiano" resolvendo pra subcategoria que o
  // lançamento já tinha). Reportar isso como "✅ atualizei" é mentira.
  const changedKeys = meaningfulKeys.filter((k) => {
    const before = (currentData as any)?.[k]
    const after = (updateFields as any)[k]
    if (before === null || before === undefined) return true
    if (typeof after === 'number' || typeof before === 'number') {
      return Number(before) !== Number(after)
    }
    return String(before).trim().toLowerCase() !== String(after).trim().toLowerCase()
  })
  if (changedKeys.length === 0) {
    console.warn('[edit_last_entry_noop_values_guard]', JSON.stringify({
      phone, tableId, requested_keys: Object.keys(updates), fields: meaningfulKeys,
    }))
    return {
      success: false,
      failure_kind: 'noop',
      message: '_Esse lançamento já está exatamente assim — não mudei nada._\n\nMe diz o que quer ajustar: _valor_, _descrição_, _categoria_ ou _data_.',
    }
  }

  const { data: updatedRows, error: updateErr } = await supabase
    .from(table)
    .update(updateFields)
    .eq('id', tableId)
    .eq('organization_id', orgId)
    .select('id')

  if (updateErr) {
    console.error(`❌ edit_last_entry DB error: ${updateErr.message}`)
    return { success: false, message: getRandomError('db_error') }
  }

  // Ledger-backed: sem linha afetada NÃO houve escrita. Nunca confirmar.
  if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
    console.error('[edit_last_entry_zero_rows]', JSON.stringify({ phone, tableId, table, orgId }))
    return {
      success: false,
      failure_kind: 'not_found',
      message: '_Não consegui aplicar essa alteração agora — o lançamento não foi encontrado ou já foi removido._\n\nDá uma olhada no app que eu te ajudo daqui.',
    }
  }

  if (cardSwapTo) {
    console.log(`💳 [edit_last_entry_card_swap] ${cardSwapFrom ?? 'null'} → ${cardSwapTo.id} (${cardSwapTo.name})`)
  }

  // ─── Aprender com a correção do usuário (auditoria 30/07) ───────────────
  // Se o usuário corrigiu categoria/subcategoria via WhatsApp, isso é a
  // verdade mais forte que existe: vira regra `manual` pra que o MESMO
  // comerciante nunca mais caia em "Compras › Geral".
  if (updates.category || updates.subcategory !== undefined) {
    try {
      const learnUserId = String((currentData as any)?.user_id ?? '') || null
      const learnDescription = String(updates.description ?? currentData?.descricao ?? '').trim() || null
      const learnCategoria = String(updateFields.categoria ?? currentData?.categoria ?? '').trim()
      if (learnUserId && learnDescription && learnCategoria) {
        const { learnClassificationRule } = await import('../_shared/learnClassificationRule.ts')
        const res = await learnClassificationRule({
          supabase,
          orgId,
          userId: learnUserId,
          description: learnDescription,
          categoria: learnCategoria,
          subcategoria: (updateFields.subcategoria ?? currentData?.subcategoria ?? null) as string | null,
          tipo: table === 'contas_pagar' ? 'pagar' : 'receber',
          via: 'whatsapp_edit',
          force: true,
        })
        console.log('[edit_learned_rule]', JSON.stringify({
          outcome: res.outcome, keyword: res.keyword, categoria: learnCategoria,
        }))
      }
    } catch (e) {
      console.warn('[edit_learn_rule_failed]', (e as Error).message)
    }
  }




  // ─── Series propagation (incidente 05/05/26) ───
  // Quando o usuário corrige o VALOR via WhatsApp ("211,14 é o valor da parcela",
  // "muda pra 50") e o lançamento ativo faz parte de uma série parcelada/recorrente,
  // o novo valor precisa propagar pra TODAS as parcelas pendentes da mesma série,
  // não só pra parcela ativa. Caso contrário ficamos com valores mistos no extrato
  // (parcela 1 = R$ 4.433,94 + parcelas 2..21 = R$ 211,14 cada = total absurdo).
  let seriesPropagatedCount = 0
  let seriesTotalAmount: number | null = null
  if (updates.amount !== undefined && updates.amount > 0) {
    try {
      const { data: groupRow } = await supabase
        .from(table)
        .select('recurrence_group_id, total_parcelas')
        .eq('id', tableId)
        .maybeSingle()
      const grpId = (groupRow as any)?.recurrence_group_id
      const totalParcelas = Number((groupRow as any)?.total_parcelas || 0)
      if (grpId && totalParcelas > 1) {
        const { data: propagated } = await supabase
          .from(table)
          .update({ valor: updates.amount, updated_at: new Date().toISOString() })
          .eq('recurrence_group_id', grpId)
          .eq('organization_id', orgId)
          .in('status', ['pendente', 'vencido'])
          .neq('id', tableId)
          .select('id')
        seriesPropagatedCount = (propagated || []).length
        seriesTotalAmount = Number((updates.amount * totalParcelas).toFixed(2))
        console.log(`🔁 series_value_propagated: group=${grpId} updated=${seriesPropagatedCount} parcelas total=${seriesTotalAmount}`)
      }
    } catch (propErr) {
      console.warn('series_value_propagation_failed:', (propErr as Error).message)
    }
  }

  // Also update the transactions table in parallel using the original transaction_id.
  // Para séries parceladas, transactions.amount representa o TOTAL da compra,
  // não o valor de uma parcela individual.
  if (transactionId) {
    const txUpdate: any = { updated_at: new Date().toISOString() }
    if (updates.amount !== undefined && updates.amount > 0) {
      txUpdate.amount = seriesTotalAmount ?? updates.amount
    }
    if (updates.category) txUpdate.category = updates.category
    if (updates.subcategory) txUpdate.subcategory = updates.subcategory
    if (updates.description) txUpdate.description = updates.description
    await supabase.from('transactions').update(txUpdate).eq('id', transactionId).eq('organization_id', orgId)
  }

  const changeLines: string[] = []
  if (updates.amount !== undefined && updates.amount > 0) {
    const oldVal = Number(currentData.valor).toFixed(2).replace('.', ',')
    const newVal = updates.amount.toFixed(2).replace('.', ',')
    changeLines.push(`💰 R$${oldVal} → R$${newVal}`)
    if (seriesPropagatedCount > 0 && seriesTotalAmount != null) {
      const totalFmt = seriesTotalAmount.toFixed(2).replace('.', ',')
      changeLines.push(`🔁 Atualizei ${seriesPropagatedCount} parcela(s) da mesma série · _total da compra: R$${totalFmt}_`)
    }
  }
  if (updates.category) {
    const oldCatDisplay = displayCategory(currentData.categoria)
    const newCatDisplay = displayCategory(updates.category)
    const oldSubDisplay = currentData.subcategoria ? ` (*${displaySubcategoryLabel(currentData.subcategoria)}*)` : ''
    const newSubDisplay = updates.subcategory ? ` (*${displaySubcategoryLabel(updates.subcategory)}*)` : (currentData.subcategoria && !updates.category ? ` (*${displaySubcategoryLabel(currentData.subcategoria)}*)` : '')
    changeLines.push(`📂 *${oldCatDisplay}*${oldSubDisplay} → *${newCatDisplay}*${newSubDisplay}`)
  } else if (updates.subcategory) {
    const catDisplay = displayCategory(currentData.categoria)
    const oldSubDisplay = displaySubcategoryLabel(currentData.subcategoria)
    changeLines.push(`📂 *${catDisplay}*: *${oldSubDisplay}* → *${displaySubcategoryLabel(updates.subcategory)}*`)
  }
  if (updates.description) changeLines.push(`📝 ${currentData.descricao || 'sem descrição'} → ${updates.description}`)
  if (updates.due_date && updateFields.data_vencimento) {
    changeLines.push(`📅 Vencimento: *${currentData.data_vencimento || '—'}* → *${updateFields.data_vencimento}*`)
  }
  if (updates.target_billing_month && currentData.billing_month) {
    changeLines.push(`📅 Fatura: *${billingLabel(currentData.billing_month)}* → *${billingLabel(updates.target_billing_month)}*`)
  }
  if (cardSwapTo) {
    let oldCardName: string | null = null
    if (cardSwapFrom) {
      try {
        const { data: oldCard } = await supabase.from('credit_cards').select('name').eq('id', cardSwapFrom).maybeSingle()
        oldCardName = oldCard?.name ?? null
      } catch (_) { /* não-fatal */ }
    }
    changeLines.push(`💳 *${oldCardName ?? 'sem cartão'}* → *${cardSwapTo.name}*`)
  }


  const changesSummary = changeLines.join('\n')
  console.log(`✅ edit_last_entry: updated tableId=${tableId} — ${changeLines.join(', ')}`)

  // ─── LEARNING: persist classification rule when user corrects category/subcategory ───
  // CRITICAL: when the user corrects, FIRST delete any stale auto-rule that may have caused
  // the wrong classification, THEN learn the new one (only if keyword is valid + non-generic).
  if ((updates.category || updates.subcategory) && currentData.descricao) {
    try {
      const ruleTipo = txType === 'income' ? 'receber' : 'pagar'
      const descLower = String(currentData.descricao).toLowerCase()

      // 1) Delete any auto-learned rule whose keyword appears in the description and led to the wrong classification
      try {
        const { data: candidateRules } = await supabase.from('classification_rules')
          .select('id, keyword, source, categoria')
          .eq('organization_id', orgId)
          .eq('tipo', ruleTipo)
          .in('source', ['auto', 'whatsapp_correction'])

        const toDelete: string[] = []
        for (const r of (candidateRules || []) as any[]) {
          const kw = (r.keyword || '').toLowerCase()
          if (!kw) continue
          if (descLower.includes(kw) && r.categoria !== (updates.category || currentData.categoria)) {
            toDelete.push(r.id)
          }
        }
        if (toDelete.length > 0) {
          await supabase.from('classification_rules').delete().in('id', toDelete)
          console.log(`🧹 Invalidated ${toDelete.length} stale auto-rule(s) after user correction`)
        }
      } catch (delErr) {
        console.warn('🧹 Stale-rule cleanup failed (non-fatal):', delErr instanceof Error ? delErr.message : delErr)
      }

      // 2) Learn the new rule ONLY if the keyword passes validation (non-generic, ≥4 chars)
      const ruleKeyword = extractKeywordSrv(currentData.descricao, currentData.descricao)
      const ruleCategoria = updates.category || currentData.categoria
      const ruleSubcategoria = normalizeSubcategoria(updates.subcategory ?? currentData.subcategoria)
      if (ruleKeyword && isValidLearnableKeyword(ruleKeyword) && ruleCategoria && ruleCategoria !== 'outros') {
        await supabase.from('classification_rules').upsert({
          organization_id: orgId,
          user_id: currentData.user_id,
          keyword: ruleKeyword,
          fornecedor: currentData.descricao,
          categoria: ruleCategoria,
          subcategoria: ruleSubcategoria,
          tipo: ruleTipo,
          source: 'whatsapp_correction',
          last_corrected_at: new Date().toISOString(),
        }, { onConflict: 'organization_id,keyword,tipo', ignoreDuplicates: false })
        console.log(`🧠 Learned rule: "${ruleKeyword}" → ${ruleCategoria}/${ruleSubcategoria || '-'} (${ruleTipo})`)
      } else {
        console.log(`⏭️ Correction-learn skipped — keyword invalid for "${currentData.descricao}"`)
      }
    } catch (learnErr) {
      console.warn('🧠 Failed to persist classification rule (non-fatal):', learnErr instanceof Error ? learnErr.message : learnErr)
    }
  }

  const typeIndicator = txType === 'income' ? ' (receita)' : ' (despesa)'
  let editMessage = `✏️ *Lançamento alterado*${typeIndicator}\n${changesSummary}`

  if (editCategoryFellBack) {
    // Fix 60 — copy curta. Se há uma sugestão razoável (ex.: nativa próxima),
    // oferece UMA opção concreta. Sem dump de 22 categorias.
    void editAliasSuggestion // reservado pra evolução; hoje resolver já decide silenciosamente
    editMessage += `\n\n💡 Não tenho a categoria "*${editOriginalCategory}*" — deixei em *Outros*.\nSe quiser mudar, me diz: _"muda pra Alimentação"_ (ou outra que já exista no seu perfil).`
  }

  return {
    success: true,
    edited_id: tableId,
    message: editMessage,
    table: table as 'contas_pagar' | 'contas_receber',
    description: updates.description ?? (currentData.descricao as string | undefined),
    amount: (updates.amount !== undefined && updates.amount > 0) ? updates.amount : Number(currentData.valor),
  }
}

export async function executeRetargetLastEdit(
  supabase: any,
  phone: string,
  orgId: string,
  updates: Parameters<typeof executeEditLastEntry>[3],
  target: NonNullable<Parameters<typeof executeEditLastEntry>[6]>,
): Promise<Awaited<ReturnType<typeof executeEditLastEntry>>> {
  // Uma única chamada produz um único UPDATE SQL com rollback+correção, evitando
  // estado intermediário visível. O executor compartilhado preserva guards,
  // espelho em transactions, cartão, L1/L2 e confirmação lastreada.
  return await executeEditLastEntry(supabase, phone, orgId, updates, undefined, undefined, target)
}

/** Parser mínimo pt-BR para edição de vencimento no helper legado/state-first. */
function parseFreeDateForEdit(input: string, baseToday?: string): string | null {
  const raw = String(input || '').trim().toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[!.,;]+$/g, '')
    .replace(/^(?:vence(?:\s+dia)?|vencimento(?:\s+dia)?|data\s+de\s+vencimento|para|pra|no\s+dia|dia)\s+/i, 'dia ')
    .trim()
  if (!raw) return null
  const today = baseToday || todayBRT()
  const [ty, tm, td] = today.split('-').map(Number)
  const pad = (n: number) => String(n).padStart(2, '0')
  const valid = (y: number, m: number, d: number) => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return null
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
    return `${y}-${pad(m)}-${pad(d)}`
  }
  if (raw === 'hoje') return today
  if (raw === 'amanha') return new Date(Date.UTC(ty, tm - 1, td + 1)).toISOString().slice(0, 10)
  if (raw === 'ontem') return new Date(Date.UTC(ty, tm - 1, td - 1)).toISOString().slice(0, 10)
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (iso) return valid(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  const dmy = raw.match(/^(?:dia\s+)?(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/)
  if (dmy) {
    let y = dmy[3] ? Number(dmy[3]) : ty
    if (y < 100) y += 2000
    return valid(y, Number(dmy[2]), Number(dmy[1]))
  }
  const dayOnly = raw.match(/^(?:dia\s+)?(\d{1,2})$/)
  if (dayOnly) {
    const d = Number(dayOnly[1])
    const candidate = new Date(Date.UTC(ty, tm - 1, d))
    const todayMs = Date.UTC(ty, tm - 1, td)
    if (candidate.getTime() < todayMs - 5 * 86_400_000) {
      return valid(tm === 12 ? ty + 1 : ty, tm === 12 ? 1 : tm + 1, d)
    }
    return valid(ty, tm, d)
  }
  return null
}

// ─── Save conversation messages ────────────────────────────────────────────────

/**
 * Fase 3a — extrai do metadata do recibo os ids de lançamento que aquela
 * resposta representa. Tolerante: nomes diferentes por caminho do pipeline.
 */
function collectEntryRefs(meta: Record<string, unknown>): string[] {
  const out: string[] = []
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.length >= 8) out.push(v)
  }
  for (const key of ['entry_ids', 'transaction_ids', 'registered_ids', 'created_ids']) {
    const arr = meta[key]
    if (Array.isArray(arr)) for (const v of arr) push(v)
  }
  for (const key of ['entry_id', 'transaction_id', 'conta_id', 'registered_id']) push(meta[key])
  const items = meta.registered_items
  if (Array.isArray(items)) {
    for (const it of items) {
      if (it && typeof it === 'object') push((it as any).id ?? (it as any).entry_id)
    }
  }
  return Array.from(new Set(out)).slice(0, 20)
}

async function saveConversation(supabase: any, phone: string, orgId: string | null, userContent: string, assistantReply: string, mediaType: string | null, metadata: any = {}, messageId?: string, delivered: boolean = true) {
  // Fix 14: contract_version e capability_id NUNCA são hardcoded.
  // - contract_version sempre vem da fonte canônica (intentContract.ts).
  // - capability_id obrigatório no metadata; quando o caller passa só `action`
  //   (caminho legacy do index.ts), derivamos `capability_id = legacy:<action>`.
  //   Quando nem isso vem, marcamos UNTAGGED e gritamos no log — pra qualquer
  //   handler novo aparecer instantaneamente como bug observável em vez de
  //   sumir no escuro.
  // - Isso transforma a query `SELECT capability_id, count(*) FROM whatsapp_conversations`
  //   no mapa vivo de quem está respondendo o que.
  const incoming = (metadata && typeof metadata === 'object') ? metadata as Record<string, unknown> : {}
  let derivedCap = incoming.capability_id as string | undefined
  if (!derivedCap) {
    if (incoming.action) derivedCap = `legacy:${incoming.action}`
    else if (incoming.status) derivedCap = `system:${incoming.status}`
    else derivedCap = 'UNTAGGED'
  }
  const enrichedMetadata: Record<string, unknown> = {
    ...incoming,
    contract_version: incoming.contract_version ?? INTENT_CONTRACT_VERSION,
    capability_id: derivedCap,
    intent_source: incoming.intent_source ?? (derivedCap.startsWith('legacy:') ? 'legacy_path' : derivedCap.startsWith('system:') ? 'system_path' : 'unknown'),
    delivered,
    ...(messageId && !incoming.inbound_message_id ? { inbound_message_id: messageId } : {}),
  }
  if (derivedCap === 'UNTAGGED') {
    console.error('[saveConversation] UNTAGGED — caminho sem capability_id/action/status', {
      phone: phone.slice(-4),
      preview: assistantReply.slice(0, 80),
    })
  }

  // Fix 10: Quando há messageId (placeholder), atualizamos só o conteúdo do user.
  if (messageId) {
    await supabase.from('whatsapp_conversations')
      .update({ content: userContent, organization_id: orgId })
      .eq('message_id', messageId)
      .eq('role', 'user')
  }

  // Fase 3a — grava o elo: o `message_id` que a Evolution devolveu para ESTA
  // resposta e os lançamentos que ela representa. Nada lê esses campos para
  // decidir nada; é o histórico que a Fase 3b consome depois.
  let outboundId: string | null = null
  try {
    const cleanNum = String(phone).replace('@s.whatsapp.net', '')
    const hash = await sha256(assistantReply).catch(() => assistantReply.slice(0, 200))
    outboundId = _takeOutboundId(`${cleanNum}:${hash}`)
  } catch { /* sem elo: comportamento idêntico ao de antes */ }

  const entryRefs = collectEntryRefs(incoming)
  if (entryRefs.length) enrichedMetadata.entry_refs = entryRefs

  const rows = [
    ...(messageId ? [] : [{ phone, organization_id: orgId, role: 'user', content: userContent, media_type: mediaType || 'text', metadata: {} }]),
    {
      phone,
      organization_id: orgId,
      role: 'assistant',
      content: assistantReply,
      media_type: 'text',
      metadata: enrichedMetadata,
      delivered,
      ...(outboundId ? { message_id: outboundId } : {}),
    },
  ]
  if (rows.length > 0) {
    await supabase.from('whatsapp_conversations').insert(rows)
  }

  // Fix 11: se a entrega falhou, persiste pra fila de re-delivery.
  // Não bloqueia o fluxo principal — fire-and-forget.
  // I.59 — cópia suprimida pela trava do mesmo turno não é falha de entrega.
  const suppressedByLock = !!(metadata && typeof metadata === 'object' && (metadata as any).delivery_error === 'reply_lock_duplicate_in_turn')
  if (!delivered && !suppressedByLock && assistantReply && phone) {
    persistPendingDelivery(supabase, {
      phone,
      organization_id: orgId,
      instance: (metadata && typeof metadata === 'object' && (metadata as any).instance) || null,
      content: assistantReply,
      media_type: 'text',
      metadata: enrichedMetadata,
      last_error: (metadata && typeof metadata === 'object' && (metadata as any).delivery_error) || 'delivery_failed',
      source: 'delivery_retry',
    }).catch((e) => console.warn('[saveConversation] persistPendingDelivery failed:', e instanceof Error ? e.message : e))
  }
}

// ─── Execute finance query against the database ───────────────────────────────

async function executeFinanceQuery(
  supabase: any,
  orgId: string,
  params: { query_type: string; category_filter?: string; month_offset?: number }
): Promise<any> {
  const offset = params.month_offset ?? 0
  const now = new Date()
  const targetMonth = new Date(now.getFullYear(), now.getMonth() + offset, 1)
  const monthStart = toDateStringBRT(targetMonth)
  const monthEnd = toDateStringBRT(new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0))

  console.log(`📊 executeFinanceQuery: type=${params.query_type}, org=${orgId}, period=${monthStart}~${monthEnd}, cat=${params.category_filter || 'all'}`)

  switch (params.query_type) {
    case 'monthly_summary': {
      // Include both 'pago' (with data_pagamento) and 'pendente' (with data_vencimento) for comprehensive view
      const { data: despesasPagas } = await supabase
        .from('contas_pagar')
        .select('valor')
        .eq('organization_id', orgId)
        .eq('status', 'pago')
        .gte('data_pagamento', monthStart)
        .lte('data_pagamento', monthEnd)

      const { data: despesasPendentes } = await supabase
        .from('contas_pagar')
        .select('valor')
        .eq('organization_id', orgId)
        .eq('status', 'pendente')
        .gte('data_vencimento', monthStart)
        .lte('data_vencimento', monthEnd)

      const { data: receitas } = await supabase
        .from('contas_receber')
        .select('valor')
        .eq('organization_id', orgId)
        .eq('status', 'recebido')
        .gte('data_recebimento', monthStart)
        .lte('data_recebimento', monthEnd)

      const allDespesas = [...(despesasPagas || []), ...(despesasPendentes || [])]
      const totalDespesas = allDespesas.reduce((s: number, r: any) => s + Number(r.valor), 0)
      const totalReceitas = (receitas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

      return {
        period: `${monthStart} a ${monthEnd}`,
        total_despesas: totalDespesas,
        total_receitas: totalReceitas,
        saldo: totalReceitas - totalDespesas,
        num_despesas: allDespesas.length,
        num_receitas: (receitas || []).length,
      }
    }

    case 'category_expenses': {
      let query = supabase
        .from('contas_pagar')
        .select('valor, categoria, subcategoria, descricao, data_pagamento, data_vencimento, fornecedor')
        .eq('organization_id', orgId)
        .in('status', ['pago', 'pendente'])
        .gte('data_vencimento', monthStart)
        .lte('data_vencimento', monthEnd)
        .order('data_vencimento', { ascending: false })
        .limit(20)

      if (params.category_filter) {
        const normalizedFilter = normalizeCategory(params.category_filter)
        query = query.eq('categoria', normalizedFilter)
      }

      const { data } = await query
      const total = (data || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

      return {
        period: `${monthStart} a ${monthEnd}`,
        category: params.category_filter || 'todas',
        total,
        count: (data || []).length,
        items: (data || []).map((r: any) => ({
          valor: r.valor,
          descricao: r.descricao,
          subcategoria: r.subcategoria,
          fornecedor: r.fornecedor,
          data: r.data_pagamento || r.data_vencimento,
        })),
      }
    }

    case 'recent_transactions': {
      const { data: despesas } = await supabase
        .from('contas_pagar')
        .select('valor, categoria, subcategoria, descricao, data_vencimento, status, fornecedor')
        .eq('organization_id', orgId)
        .in('status', ['pago', 'pendente'])
        .order('data_vencimento', { ascending: false })
        .limit(10)

      return {
        transactions: (despesas || []).map((r: any) => ({
          valor: r.valor,
          categoria: displayCategory(r.categoria),
          descricao: r.descricao,
          fornecedor: r.fornecedor,
          data: r.data_vencimento,
          status: r.status,
        })),
        count: (despesas || []).length,
      }
    }

    case 'pending_bills': {
      const today = todayBRT()
      const nextWeek = toDateStringBRT(new Date(Date.now() + 7 * 86400000))

      const { data } = await supabase
        .from('contas_pagar')
        .select('valor, descricao, data_vencimento, categoria, fornecedor')
        .eq('organization_id', orgId)
        .eq('status', 'pendente')
        .lte('data_vencimento', nextWeek)
        .order('data_vencimento', { ascending: true })
        .limit(20)

      const total = (data || []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      const overdue = (data || []).filter((r: any) => r.data_vencimento < today)

      return {
        pending: (data || []).map((r: any) => ({
          valor: r.valor,
          descricao: r.descricao,
          vencimento: r.data_vencimento,
          categoria: displayCategory(r.categoria),
          fornecedor: r.fornecedor,
          atrasada: r.data_vencimento < today,
        })),
        total,
        count: (data || []).length,
        overdue_count: overdue.length,
      }
    }

    case 'balance': {
      const { data: despesas } = await supabase
        .from('contas_pagar')
        .select('valor')
        .eq('organization_id', orgId)
        .eq('status', 'pago')
        .gte('data_pagamento', monthStart)
        .lte('data_pagamento', monthEnd)

      const { data: receitas } = await supabase
        .from('contas_receber')
        .select('valor')
        .eq('organization_id', orgId)
        .eq('status', 'recebido')
        .gte('data_recebimento', monthStart)
        .lte('data_recebimento', monthEnd)

      const totalDespesas = (despesas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      const totalReceitas = (receitas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

      return {
        period: `${monthStart} a ${monthEnd}`,
        receitas: totalReceitas,
        despesas: totalDespesas,
        saldo: totalReceitas - totalDespesas,
      }
    }

    case 'category_breakdown': {
      // Align with monthly_summary: use status='pago' + data_pagamento for consistency
      // Also include 'pendente' entries using data_vencimento as fallback for WhatsApp-registered items
      const { data: paidExpenses } = await supabase
        .from('contas_pagar')
        .select('valor, categoria, subcategoria')
        .eq('organization_id', orgId)
        .eq('status', 'pago')
        .gte('data_pagamento', monthStart)
        .lte('data_pagamento', monthEnd)

      const { data: pendingExpenses } = await supabase
        .from('contas_pagar')
        .select('valor, categoria, subcategoria')
        .eq('organization_id', orgId)
        .eq('status', 'pendente')
        .gte('data_vencimento', monthStart)
        .lte('data_vencimento', monthEnd)

      const allExpenses = [...(paidExpenses || []), ...(pendingExpenses || [])]

      const grouped: Record<string, { total: number; count: number; subcategories: Record<string, number> }> = {}
      for (const r of (allExpenses || [])) {
        const cat = r.categoria || 'outros'
        if (!grouped[cat]) grouped[cat] = { total: 0, count: 0, subcategories: {} }
        grouped[cat].total += Number(r.valor)
        grouped[cat].count += 1
        const sub = r.subcategoria || 'Outros'
        grouped[cat].subcategories[sub] = (grouped[cat].subcategories[sub] || 0) + Number(r.valor)
      }

      const grandTotal = Object.values(grouped).reduce((s, g) => s + g.total, 0)
      const categories = Object.entries(grouped)
        .sort((a, b) => b[1].total - a[1].total)
        .map(([cat, data]) => ({
          categoria: displayCategory(cat),
          total: data.total,
          percentual: grandTotal > 0 ? Math.round((data.total / grandTotal) * 100) : 0,
          count: data.count,
          subcategorias: Object.entries(data.subcategories)
            .sort((a, b) => b[1] - a[1])
            .map(([sub, val]) => ({ nome: sub, total: val })),
        }))

      return {
        period: `${monthStart} a ${monthEnd}`,
        total_geral: grandTotal,
        num_categorias: categories.length,
        categories,
      }
    }

    default:
      return { error: `Tipo de consulta desconhecido: ${params.query_type}` }
  }
}

// ─── Compare months ───────────────────────────────────────────────────────────

async function executeCompareMonths(
  supabase: any,
  orgId: string,
  monthOffset: number = -1
): Promise<any> {
  const currentSummary = await executeFinanceQuery(supabase, orgId, { query_type: 'monthly_summary', month_offset: 0 })
  const previousSummary = await executeFinanceQuery(supabase, orgId, { query_type: 'monthly_summary', month_offset: monthOffset })
  const currentCats = await executeFinanceQuery(supabase, orgId, { query_type: 'category_breakdown', month_offset: 0 })
  const previousCats = await executeFinanceQuery(supabase, orgId, { query_type: 'category_breakdown', month_offset: monthOffset })

  // Group by category using category_breakdown results
  const catMap: Record<string, { current: number; previous: number }> = {}
  for (const cat of (currentCats.categories || [])) {
    const catName = displayCategory(cat.categoria)
    catMap[catName] = catMap[catName] || { current: 0, previous: 0 }
    catMap[catName].current += Number(cat.total)
  }
  for (const cat of (previousCats.categories || [])) {
    const catName = displayCategory(cat.categoria)
    catMap[catName] = catMap[catName] || { current: 0, previous: 0 }
    catMap[catName].previous += Number(cat.total)
  }

  const calcVar = (cur: number, prev: number) => prev === 0 ? (cur > 0 ? 100 : 0) : Math.round(((cur - prev) / prev) * 1000) / 10

  const categories = Object.entries(catMap)
    .map(([categoria, vals]) => ({
      categoria,
      current: vals.current,
      previous: vals.previous,
      variacao_pct: calcVar(vals.current, vals.previous),
    }))
    .sort((a, b) => Math.abs(b.variacao_pct) - Math.abs(a.variacao_pct))
    .slice(0, 10)

  return {
    current_month: currentSummary.period,
    previous_month: previousSummary.period,
    current: { despesas: currentSummary.total_despesas, receitas: currentSummary.total_receitas },
    previous: { despesas: previousSummary.total_despesas, receitas: previousSummary.total_receitas },
    variacao_despesas_pct: calcVar(currentSummary.total_despesas, previousSummary.total_despesas),
    variacao_receitas_pct: calcVar(currentSummary.total_receitas, previousSummary.total_receitas),
    categories,
  }
}

// ─── Execute budget/card/goals status query ───────────────────────────────────

async function executeBudgetStatusQuery(supabase: any, orgId: string): Promise<any> {
  const now = new Date()
  const currentMonthStart = (() => { const b = new Date(now.getTime() - 3*60*60*1000); return new Date(b.getFullYear(), b.getMonth(), 1).toISOString().split('T')[0]; })()
  const currentMonthEnd = (() => { const b = new Date(now.getTime() - 3*60*60*1000); return new Date(b.getFullYear(), b.getMonth() + 1, 0).toISOString().split('T')[0]; })()
  const currentMonthYear = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const [budgetsRes, cardsRes, goalsRes, expensesRes] = await Promise.all([
    supabase.from('budgets').select('category, monthly_limit, subcategoria').eq('organization_id', orgId).eq('month_year', currentMonthYear),
    supabase.from('credit_cards').select('id, name, brand, credit_limit').eq('organization_id', orgId).eq('is_active', true),
    supabase.from('goals').select('title, target_amount, current_amount, deadline, is_completed').eq('organization_id', orgId).eq('is_completed', false),
    supabase.from('contas_pagar').select('valor, categoria, subcategoria, credit_card_id').eq('organization_id', orgId).in('status', ['pago', 'pendente']).gte('data_vencimento', currentMonthStart).lte('data_vencimento', currentMonthEnd),
  ])

  const allExpenses = expensesRes.data || []
  const spending: Record<string, number> = {}
  for (const exp of allExpenses) {
    const rawCat = exp.categoria || 'outros'
    const cat = normalizeCategory(rawCat)
    spending[cat] = (spending[cat] || 0) + Number(exp.valor)
    if (exp.subcategoria) {
      const compositeKey = `${cat}::${exp.subcategoria}`
      spending[compositeKey] = (spending[compositeKey] || 0) + Number(exp.valor)
    }
  }

  // Budget status (with subcategory support)
  const budgetStatus = (budgetsRes.data || []).map((b: any) => {
    const normCat = normalizeCategory(b.category)
    const budgetKey = b.subcategoria ? `${normCat}::${b.subcategoria}` : normCat
    const spent = spending[budgetKey] || 0
    const pct = b.monthly_limit > 0 ? Math.round((spent / b.monthly_limit) * 100) : 0
    const status = pct >= 100 ? 'estourado' : pct >= 80 ? 'atenção' : 'ok'
    const label = b.subcategoria ? `${displayCategory(b.category)} > ${b.subcategoria}` : displayCategory(b.category)
    return { categoria: label, limite: b.monthly_limit, gasto: spent, percentual: pct, status }
  })

  // Card usage
  const cards = (cardsRes.data || []).map((card: any) => {
    const cardExpenses = allExpenses.filter((e: any) => e.credit_card_id === card.id)
    const used = cardExpenses.reduce((s: number, e: any) => s + Number(e.valor), 0)
    const limit = Number(card.credit_limit)
    const pct = limit > 0 ? Math.round((used / limit) * 100) : 0
    const status = pct >= 100 ? 'estourado' : pct >= 90 ? 'atenção' : 'ok'
    return { nome: card.name, bandeira: card.brand, limite: limit, usado: used, percentual: pct, status }
  })

  // Goals
  const goalsStatus = (goalsRes.data || []).map((g: any) => {
    const pct = Number(g.target_amount) > 0 ? Math.round((Number(g.current_amount) / Number(g.target_amount)) * 100) : 0
    return { titulo: g.title, meta: Number(g.target_amount), atual: Number(g.current_amount), percentual: pct, prazo: g.deadline }
  })

  return {
    periodo: `${currentMonthStart} a ${currentMonthEnd}`,
    orcamentos: budgetStatus,
    cartoes: cards,
    metas: goalsStatus,
    sem_orcamento: budgetStatus.length === 0,
    sem_cartao: cards.length === 0,
    sem_metas: goalsStatus.length === 0,
  }
}

// ─── Contribute to goal ────────────────────────────────────────────────────────

async function executeContributeGoal(
  supabase: any,
  orgId: string,
  userId: string,
  params: { goal_name: string; amount: number }
): Promise<any> {
  const { goal_name, amount } = params
  console.log(`🎯 contribute_goal: "${goal_name}" +R$${amount}`)

  // Fetch active goals with fuzzy match
  const { data: goals, error } = await supabase
    .from('goals')
    .select('id, title, current_amount, target_amount, is_completed')
    .eq('organization_id', orgId)
    .eq('is_completed', false)
    .ilike('title', `%${goal_name}%`)

  if (error) {
    console.error('❌ contribute_goal fetch error:', error.message)
    return { success: false, error: 'Não consegui acessar suas metas neste momento. Tente novamente em instantes! 🎯' }
  }

  if (!goals || goals.length === 0) {
    // List all active goals for context
    const { data: allGoals } = await supabase
      .from('goals')
      .select('title')
      .eq('organization_id', orgId)
      .eq('is_completed', false)
    const available = (allGoals || []).map((g: any) => g.title)
    return { success: false, error: `Não encontrei uma meta com esse nome. 🎯 Suas metas ativas são: ${available.join(', ')}. Qual delas você quer? Ou crie novas no app em *Meus Sonhos*!`, metas_disponiveis: available }
  }

  if (goals.length > 1) {
    return {
      success: false,
      error: 'Múltiplas metas encontradas',
      options: goals.map((g: any) => g.title),
    }
  }

  const goal = goals[0]
  const newAmount = Math.max(0, Number(goal.current_amount) + amount)
  const isCompleted = newAmount >= Number(goal.target_amount)

  // Insert contribution
  const { error: contribError } = await supabase
    .from('goal_contributions')
    .insert({
      goal_id: goal.id,
      user_id: userId,
      organization_id: orgId,
      amount,
      type: 'deposit',
    })

  if (contribError) {
    console.error('❌ contribute_goal insert error:', contribError.message)
    return { success: false, error: 'Ops, tive um probleminha ao registrar o aporte. Pode tentar de novo? Se persistir, é só me avisar! 🙏' }
  }

  // Update goal
  const { error: updateError } = await supabase
    .from('goals')
    .update({
      current_amount: newAmount,
      is_completed: isCompleted,
      completed_at: isCompleted ? new Date().toISOString() : null,
    })
    .eq('id', goal.id)
    .eq('organization_id', orgId)

  if (updateError) {
    console.error('❌ contribute_goal update error:', updateError.message)
    return { success: false, error: 'Ops, tive um probleminha ao atualizar a meta. Pode tentar de novo? Se persistir, é só me avisar! 🙏' }
  }

  const percentage = Number(goal.target_amount) > 0
    ? Math.round((newAmount / Number(goal.target_amount)) * 100)
    : 0

  console.log(`✅ contribute_goal: ${goal.title} → R$${newAmount}/${goal.target_amount} (${percentage}%)`)

  return {
    success: true,
    goal_title: goal.title,
    new_amount: newAmount,
    target_amount: Number(goal.target_amount),
    percentage,
    is_completed: isCompleted,
  }
}

// ─── Executor: Register Income (contas_receber) ────────────────────────────────
async function executeRegisterIncome(
  supabase: any, orgId: string, userId: string,
  params: { amount: number; description: string; category?: string; subcategory?: string; client?: string; payment_method?: string; date?: string; is_already_paid?: boolean }
) {
  try {
    const today = todayBRT()
    const isPaid = params.is_already_paid === true
    const { data: txAudit, error: txError } = await supabase.from('transactions').insert({
      user_id: userId,
      organization_id: orgId,
      type: 'income',
      amount: params.amount,
      description: params.description,
      category: params.category || 'receita',
      subcategory: params.subcategory || null,
      source: 'whatsapp',
      status: 'approved',
      approved_at: new Date().toISOString(),
      approved_by: userId,
    }).select('id').maybeSingle()
    if (txError) throw txError
    if (!txAudit?.id) throw new Error('Transaction insert returned no rows — RLS may have blocked')

    const { data, error } = await supabase.from('contas_receber').insert({
      organization_id: orgId, user_id: userId,
      valor: params.amount, descricao: params.description,
      categoria: params.category || 'receita',
      subcategoria: params.subcategory || null,
      cliente: params.client || null,
      forma_recebimento: params.payment_method || null,
      data_vencimento: params.date || today,
      ...(isPaid ? { data_recebimento: params.date || today, status: 'recebido' } : { status: 'pendente' }),
      origin_transaction_id: txAudit.id,
    }).select('id').maybeSingle()
    if (error) throw error
    if (!data) throw new Error('Insert returned no rows — RLS may have blocked')
    return { success: true, id: data.id, amount: params.amount, description: params.description }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Query Investments ────────────────────────────────────────────────
async function executeQueryInvestments(supabase: any, orgId: string) {
  try {
    const { data: investments, error } = await supabase
      .from('investments').select('*')
      .eq('organization_id', orgId).eq('is_active', true)
      .order('current_value', { ascending: false })
    if (error) throw error
    if (!investments || investments.length === 0) {
      return { success: true, total_investments: 0, message: 'Nenhum investimento cadastrado.' }
    }
    const totalInvested = investments.reduce((s: number, i: any) => s + Number(i.initial_value), 0)
    const totalCurrent = investments.reduce((s: number, i: any) => s + Number(i.current_value), 0)
    const totalProfit = totalCurrent - totalInvested
    const profitPct = totalInvested > 0 ? (totalProfit / totalInvested) * 100 : 0
    const byType: Record<string, { count: number; current: number; invested: number }> = {}
    for (const inv of investments) {
      if (!byType[inv.type]) byType[inv.type] = { count: 0, current: 0, invested: 0 }
      byType[inv.type].count++
      byType[inv.type].current += Number(inv.current_value)
      byType[inv.type].invested += Number(inv.initial_value)
    }
    const top5 = investments.slice(0, 5).map((i: any) => ({
      name: i.name, ticker: i.ticker, type: i.type,
      current_value: Number(i.current_value), initial_value: Number(i.initial_value),
      profit: Number(i.current_value) - Number(i.initial_value),
    }))
    return {
      success: true, total_investments: investments.length,
      total_invested: totalInvested, total_current: totalCurrent,
      total_profit: totalProfit, profit_percentage: Math.round(profitPct * 100) / 100,
      by_type: byType, top_positions: top5,
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Create Budget ────────────────────────────────────────────────────
async function executeCreateBudget(
  supabase: any, orgId: string, userId: string,
  params: { category: string; monthly_limit: number; month_year?: string }
) {
  try {
    const now = new Date()
    const monthYear = params.month_year || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const { data: existing } = await supabase.from('budgets')
      .select('id, monthly_limit').eq('organization_id', orgId)
      .eq('category', params.category).eq('month_year', monthYear).maybeSingle()
    if (existing) {
      return { success: false, already_exists: true, current_limit: Number(existing.monthly_limit), month_year: monthYear }
    }
    const { data, error } = await supabase.from('budgets').insert({
      organization_id: orgId, user_id: userId,
      category: params.category, monthly_limit: params.monthly_limit,
      month_year: monthYear, is_recurring: true,
    }).select('id').maybeSingle()
    if (error) throw error
    if (!data) throw new Error('Insert returned no rows — RLS may have blocked')
    return { success: true, id: data.id, category: params.category, monthly_limit: params.monthly_limit, month_year: monthYear }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Create Goal ──────────────────────────────────────────────────────
async function executeCreateGoal(
  supabase: any, orgId: string, userId: string,
  params: { title: string; target_amount: number; deadline?: string; category?: string; icon?: string }
) {
  try {
    const { data, error } = await supabase.from('goals').insert({
      organization_id: orgId, user_id: userId,
      title: params.title, target_amount: params.target_amount,
      deadline: params.deadline || null, category: params.category || 'other', icon: params.icon || '🎯',
    }).select('id, title, target_amount').maybeSingle()
    if (error) throw error
    if (!data) throw new Error('Goal insert returned no rows (RLS may have blocked)')
    return { success: true, id: data.id, title: data.title, target_amount: Number(data.target_amount) }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Schedule Bill ────────────────────────────────────────────────────
async function executeScheduleBill(
  supabase: any, orgId: string, userId: string,
  params: { amount: number; description: string; due_date: string; category?: string; subcategory?: string; recurrent?: boolean; frequency?: string }
) {
  try {
    const insertData: any = {
      organization_id: orgId, user_id: userId,
      valor: params.amount, descricao: params.description,
      data_vencimento: params.due_date, status: 'pendente',
      categoria: params.category || 'outros', subcategoria: params.subcategory || null,
    }
    if (params.recurrent) {
      insertData.recorrente = true
      insertData.recurrence_frequency = params.frequency || 'monthly'
    }
    const { data, error } = await supabase.from('contas_pagar').insert(insertData).select('id').maybeSingle()
    if (error) throw error
    if (!data) throw new Error('Insert returned no rows — RLS may have blocked')
    return { success: true, id: data.id, amount: params.amount, description: params.description, due_date: params.due_date }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Mark Bill Paid ───────────────────────────────────────────────────
async function executeMarkBillPaid(
  supabase: any, orgId: string,
  params: { description?: string; amount?: number; bill_id?: string; payment_date?: string }
) {
  try {
    const today = todayBRT()
    let query = supabase.from('contas_pagar').select('id, descricao, valor, data_vencimento')
      .eq('organization_id', orgId).eq('status', 'pendente')
    if (params.bill_id) query = query.eq('id', params.bill_id)
    const { data: candidates, error: fetchErr } = await query.order('data_vencimento', { ascending: true }).limit(20)
    if (fetchErr) throw fetchErr
    if (!candidates || candidates.length === 0) {
      return { success: false, error: 'Nenhuma conta pendente encontrada.' }
    }
    let match: any = null
    if (params.bill_id) {
      match = candidates[0]
    } else {
      const descNorm = params.description ? stripAccents(params.description.toLowerCase()) : ''
      for (const c of candidates) {
        const cDesc = stripAccents(c.descricao.toLowerCase())
        const descMatch = descNorm && (cDesc.includes(descNorm) || descNorm.includes(cDesc) || levenshtein(cDesc, descNorm) <= 3)
        const amountMatch = params.amount && Math.abs(Number(c.valor) - params.amount) < 0.02
        if (descMatch || amountMatch) { match = c; break }
      }
    }
    if (!match) {
      const list = candidates.slice(0, 5).map((c: any, i: number) =>
        `${i + 1}. ${c.descricao} — R$${Number(c.valor).toFixed(2).replace('.', ',')} (vence ${c.data_vencimento})`
      ).join('\n')
      return { success: false, error: 'Não encontrei conta com esse nome/valor.', pending_bills: list }
    }
    const { error: upErr } = await supabase.from('contas_pagar')
      .update({ status: 'pago', data_pagamento: params.payment_date || today })
      .eq('id', match.id).eq('organization_id', orgId)
    if (upErr) throw upErr
    return { success: true, bill_id: match.id, description: match.descricao, amount: Number(match.valor) }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Query Upcoming Bills ─────────────────────────────────────────────
async function executeQueryUpcomingBills(supabase: any, orgId: string, params: { days?: number }) {
  try {
    const days = params.days || 15
    const today = new Date()
    const endDate = new Date(today)
    endDate.setDate(endDate.getDate() + days)
    const todayStr = todayBRT()
    const endStr = toDateStringBRT(endDate)
    const { data: overdue } = await supabase.from('contas_pagar')
      .select('id, descricao, valor, data_vencimento, categoria')
      .eq('organization_id', orgId).eq('status', 'pendente')
      .lt('data_vencimento', todayStr).order('data_vencimento', { ascending: true }).limit(20)
    const { data: upcoming } = await supabase.from('contas_pagar')
      .select('id, descricao, valor, data_vencimento, categoria')
      .eq('organization_id', orgId).eq('status', 'pendente')
      .gte('data_vencimento', todayStr).lte('data_vencimento', endStr)
      .order('data_vencimento', { ascending: true }).limit(50)
    const overdueTotal = (overdue || []).reduce((s: number, b: any) => s + Number(b.valor), 0)
    const upcomingTotal = (upcoming || []).reduce((s: number, b: any) => s + Number(b.valor), 0)
    return {
      success: true, days, overdue_count: (overdue || []).length, overdue_total: overdueTotal,
      overdue_bills: (overdue || []).slice(0, 10).map((b: any) => ({ description: b.descricao, amount: Number(b.valor), due_date: b.data_vencimento, category: b.categoria })),
      upcoming_count: (upcoming || []).length, upcoming_total: upcomingTotal,
      upcoming_bills: (upcoming || []).slice(0, 15).map((b: any) => ({ description: b.descricao, amount: Number(b.valor), due_date: b.data_vencimento, category: b.categoria })),
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── Executor: Export Summary ───────────────────────────────────────────────────
async function executeCreateCalendarEvent(
  supabase: any,
  orgId: string,
  userId: string,
  params: { title: string; start_date: string; start_time?: string; end_time?: string; description?: string; all_day?: boolean }
): Promise<any> {
  const GCAL_CLIENT_ID = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")!;
  const GCAL_CLIENT_SECRET = Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET")!;

  const { data: tokenRow } = await supabase
    .from("google_calendar_tokens")
    .select("*")
    .eq("organization_id", orgId)
    .eq("user_id", userId)
    .maybeSingle();

  if (!tokenRow) {
    return { success: false, error: "Você ainda não conectou a sua Google Agenda neste espaço. Conecte em Configurações > Google Agenda." };
  }


  let accessToken = tokenRow.access_token;
  if (new Date(tokenRow.expires_at).getTime() <= Date.now() + 120_000) {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: GCAL_CLIENT_ID,
        client_secret: GCAL_CLIENT_SECRET,
        refresh_token: tokenRow.refresh_token,
        grant_type: "refresh_token",
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      return { success: false, error: "Falha ao renovar acesso ao Google Calendar. Reconecte em Configurações." };
    }
    accessToken = data.access_token;
    const newExpiry = new Date(Date.now() + (data.expires_in ?? 3600) * 1000).toISOString();
    await supabase.from("google_calendar_tokens").update({ access_token: accessToken, expires_at: newExpiry }).eq("id", tokenRow.id);
  }

  const calendarId = tokenRow.calendar_id || "primary";
  const isAllDay = params.all_day || !params.start_time;

  const eventBody: Record<string, unknown> = {
    summary: params.title,
    description: params.description || "",
  };

  if (isAllDay) {
    eventBody.start = { date: params.start_date };
    eventBody.end = { date: params.start_date };
  } else {
    const startDT = `${params.start_date}T${params.start_time}:00`;
    let endDT: string;
    if (params.end_time) {
      endDT = `${params.start_date}T${params.end_time}:00`;
    } else {
      const [h, m] = params.start_time!.split(':').map(Number);
      const endH = String((h + 1) % 24).padStart(2, '0');
      endDT = `${params.start_date}T${endH}:${String(m).padStart(2, '0')}:00`;
    }
    eventBody.start = { dateTime: startDT, timeZone: "America/Sao_Paulo" };
    eventBody.end = { dateTime: endDT, timeZone: "America/Sao_Paulo" };
  }

  const { data: prefs } = await supabase
    .from("gcal_sync_preferences")
    .select("reminder_minutes")
    .eq("organization_id", orgId)
    .maybeSingle();
  const reminderMin = prefs?.reminder_minutes ?? 1440;

  if (reminderMin > 0) {
    eventBody.reminders = { useDefault: false, overrides: [{ method: "popup", minutes: reminderMin }] };
  } else {
    eventBody.reminders = { useDefault: false, overrides: [] };
  }

  const gcalRes = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(eventBody),
    }
  );

  if (!gcalRes.ok) {
    const err = await gcalRes.text();
    console.error(`Google Calendar API error: ${gcalRes.status} ${err}`);
    return { success: false, error: "Erro ao criar evento no Google Calendar." };
  }

  const googleEvent = await gcalRes.json();

  const startAt = isAllDay ? `${params.start_date}T09:00:00-03:00` : `${params.start_date}T${params.start_time}:00-03:00`;
  await supabase.from("calendar_events").insert({
    organization_id: orgId,
    user_id: userId,
    title: params.title,
    description: params.description || null,
    start_at: startAt,
    all_day: isAllDay,
    event_type: "custom",
    google_event_id: googleEvent.id,
    synced_at: new Date().toISOString(),
  });

  return {
    success: true,
    title: params.title,
    date: params.start_date,
    time: params.start_time || "dia inteiro",
    reminder: reminderMin > 0 ? `${reminderMin >= 1440 ? `${reminderMin / 1440}dia(s)` : `${reminderMin / 60}h`} antes` : "sem lembrete",
  };
}

async function executeExportSummary(supabase: any, orgId: string, params: { month_offset?: number }) {
  try {
    const offset = params.month_offset || 0
    const now = new Date()
    const target = new Date(now.getFullYear(), now.getMonth() + offset, 1)
    const startDate = toDateStringBRT(target)
    const endTarget = new Date(target.getFullYear(), target.getMonth() + 1, 0)
    const endDate = toDateStringBRT(endTarget)
    const monthLabel = target.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
    const { data: expenses } = await supabase.from('contas_pagar')
      .select('valor, categoria, subcategoria, status, descricao')
      .eq('organization_id', orgId).gte('data_vencimento', startDate).lte('data_vencimento', endDate)
    const { data: income } = await supabase.from('contas_receber')
      .select('valor, categoria, status')
      .eq('organization_id', orgId).gte('data_vencimento', startDate).lte('data_vencimento', endDate)
    const totalExpenses = (expenses || []).reduce((s: number, e: any) => s + Number(e.valor), 0)
    const totalPaid = (expenses || []).filter((e: any) => e.status === 'pago').reduce((s: number, e: any) => s + Number(e.valor), 0)
    const totalPending = (expenses || []).filter((e: any) => e.status === 'pendente').reduce((s: number, e: any) => s + Number(e.valor), 0)
    const totalIncome = (income || []).reduce((s: number, i: any) => s + Number(i.valor), 0)
    const balance = totalIncome - totalExpenses
    const byCat: Record<string, number> = {}
    for (const e of (expenses || [])) {
      const cat = e.categoria || 'outros'
      byCat[cat] = (byCat[cat] || 0) + Number(e.valor)
    }
    const topCategories = Object.entries(byCat).sort(([, a], [, b]) => b - a).slice(0, 8)
      .map(([cat, val]) => ({ category: cat, total: val, percentage: totalExpenses > 0 ? Math.round((val / totalExpenses) * 100) : 0 }))
    const topExpenses = (expenses || []).sort((a: any, b: any) => Number(b.valor) - Number(a.valor)).slice(0, 5)
      .map((e: any) => ({ description: e.descricao, amount: Number(e.valor), category: e.categoria }))
    const prevTarget = new Date(target.getFullYear(), target.getMonth() - 1, 1)
    const prevStart = prevTarget.toISOString().split('T')[0]
    const prevEnd = new Date(prevTarget.getFullYear(), prevTarget.getMonth() + 1, 0).toISOString().split('T')[0]
    const { data: prevExp } = await supabase.from('contas_pagar')
      .select('valor').eq('organization_id', orgId).gte('data_vencimento', prevStart).lte('data_vencimento', prevEnd)
    const prevTotal = (prevExp || []).reduce((s: number, e: any) => s + Number(e.valor), 0)
    const variation = prevTotal > 0 ? Math.round(((totalExpenses - prevTotal) / prevTotal) * 100) : 0
    return {
      success: true, month: monthLabel, total_income: totalIncome, total_expenses: totalExpenses,
      total_paid: totalPaid, total_pending: totalPending, balance,
      top_categories: topCategories, top_expenses: topExpenses,
      vs_previous_month: { previous_total: prevTotal, variation_percentage: variation },
      expense_count: (expenses || []).length, income_count: (income || []).length,
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── FASE 1 (P0): Tools de gestão de plano via WhatsApp ─────────────────────────
// Catálogo de planos — rótulos, cotas e destaques ficam aqui; PREÇO nunca.
// O valor sai sempre de `_shared/pricing.ts` (fonte única), inclusive para as
// chaves legadas, que resolvem pelo alias canônico.
type PlanCatalogEntry = { label: string; price: string; raw: number; type: 'pf' | 'pj'; users: number; whatsapp: number; chat: number; highlights: string[]; legacy?: boolean }

const PLAN_CATALOG_BASE: Record<string, Omit<PlanCatalogEntry, 'price' | 'raw'>> = {
  // Grade V8 (vigente — é o que a Axia oferece)
  pessoal:          { label: 'Pessoal',      type: 'pf', users: 1,  whatsapp: 70,   chat: 5,   highlights: ['WhatsApp IA + Investimentos', 'Metas e orçamentos'] },
  pessoal_plus:     { label: 'Pessoal+',     type: 'pf', users: 1,  whatsapp: 145,  chat: 50,  highlights: ['Mais popular', 'Recibos por foto e importação de fatura'] },
  casal:            { label: 'Casal',        type: 'pf', users: 2,  whatsapp: 290,  chat: 100, highlights: ['2 usuários', 'Tudo compartilhado, sem aprovação'] },
  casal_plus:       { label: 'Casal+',       type: 'pf', users: 2,  whatsapp: 1000, chat: 500, highlights: ['Consultor financeiro digital', 'Importação ilimitada'] },
  empresarial:      { label: 'Empresarial',  type: 'pj', users: 3,  whatsapp: 200,  chat: 100, highlights: ['Aprovação de gastos', 'Até 3 usuários'] },
  empresarial_plus: { label: 'Empresarial+', type: 'pj', users: 10, whatsapp: 600,  chat: 400, highlights: ['Cartões corporativos', 'Até 10 usuários'] },
  // Chaves legadas — só para reconhecer o plano atual de quem ainda não migrou.
  pf_essencial:  { label: 'Essencial',  type: 'pf', users: 1,  whatsapp: 70,   chat: 5,    highlights: [], legacy: true },
  pf_casal:      { label: 'Casal',      type: 'pf', users: 2,  whatsapp: 290,  chat: 100,  highlights: [], legacy: true },
  pf_avancado:   { label: 'Avançado',   type: 'pf', users: 1,  whatsapp: 145,  chat: 50,   highlights: [], legacy: true },
  pf_ilimitado:  { label: 'Ilimitado',  type: 'pf', users: 1,  whatsapp: 1000, chat: 500,  highlights: [], legacy: true },
  pj_starter:    { label: 'Starter',    type: 'pj', users: 3,  whatsapp: 200,  chat: 100,  highlights: [], legacy: true },
  pj_business:   { label: 'Business',   type: 'pj', users: 10, whatsapp: 600,  chat: 400,  highlights: [], legacy: true },
  pj_enterprise: { label: 'Enterprise', type: 'pj', users: 25, whatsapp: 2000, chat: 1500, highlights: [], legacy: true },
}

const PLAN_CATALOG: Record<string, PlanCatalogEntry> = Object.fromEntries(
  Object.entries(PLAN_CATALOG_BASE).map(([key, base]) => {
    const raw = planMonthlyPrice(key)
    // Nome e situação de venda saem do catálogo único (_shared/planCatalog.ts).
    return [key, { ...base, label: planName(key), legacy: !SHARED_PLAN_CATALOG[key]?.sold, raw, price: formatBRL(raw) }]
  }),
)

async function executeQueryPlanOptions(
  supabase: any, orgId: string,
  params: { type?: 'pf' | 'pj' | 'all' }
) {
  try {
    const { data: org } = await supabase.from('organizations')
      .select('plan_status, trial_expires_at, stripe_subscription_id, type')
      .eq('id', orgId).maybeSingle()
    const currentPlan = org?.plan_status || 'trial'
    const currentLabel = planName(currentPlan)
    const filter = params.type || 'all'
    // Limites de usuários vêm de plan_limits e o saldo de unidades de plan_price_snapshots.
    const [{ data: limits }, { data: snapshots }] = await Promise.all([
      supabase.from('plan_limits').select('plan_key, users_limit'),
      supabase.from('plan_price_snapshots').select('plan_key, units_pool').eq('is_current', true).eq('billing_period', 'monthly'),
    ])
    const limitOf = new Map<string, any>((limits ?? []).map((l: any) => [l.plan_key, l]))
    const poolOf = new Map<string, number>((snapshots ?? []).map((s: any) => [s.plan_key, Number(s.units_pool ?? 0)]))
    const plans = Object.entries(PLAN_CATALOG)
      .filter(([_, p]) => !p.legacy && (filter === 'all' || p.type === filter))
      .map(([key, p]) => ({
        key,
        label: p.label,
        price: p.price,
        users: limitOf.get(key)?.users_limit ?? p.users,
        units_pool: poolOf.get(key) ?? null,
        all_channels_included: true,
        highlights: p.highlights,
        is_current: key === currentPlan,
      }))
    return {
      success: true,
      current_plan: currentPlan,
      current_plan_label: currentLabel,
      trial_expires_at: org?.trial_expires_at || null,
      has_active_subscription: !!org?.stripe_subscription_id,
      plans,
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

async function executeRequestPlanChange(
  supabase: any, orgId: string,
  params: { target_plan: string; reason?: string }
) {
  try {
    const target = (params.target_plan || '').toLowerCase().trim()
    if (!PLAN_CATALOG[target]) {
      return {
        success: false,
        error: `Plano "${target}" não existe.`,
        valid_plans: Object.keys(PLAN_CATALOG),
      }
    }
    const { data: org } = await supabase.from('organizations')
      .select('plan_status').eq('id', orgId).maybeSingle()
    const currentPlan = org?.plan_status || 'trial'
    if (currentPlan === target) {
      return {
        success: false,
        already_on_plan: true,
        plan_label: PLAN_CATALOG[target].label,
      }
    }
    const targetInfo = PLAN_CATALOG[target]
    const currentRaw = PLAN_CATALOG[currentPlan]?.raw || 0
    const isUpgrade = targetInfo.raw > currentRaw
    const upgradeUrl = `https://${AXIA_URLS.upgrade}?plan=${encodeURIComponent(target)}&from=wa`
    return {
      success: true,
      action: isUpgrade ? 'upgrade' : 'downgrade',
      target_plan: target,
      target_plan_label: targetInfo.label,
      target_plan_price: targetInfo.price,
      current_plan: currentPlan,
      current_plan_label: PLAN_CATALOG[currentPlan]?.label || currentPlan,
      checkout_url: upgradeUrl,
      message_hint: `Para ${isUpgrade ? 'fazer o upgrade para' : 'mudar para'} o plano ${targetInfo.label} (${targetInfo.price}/mês), abre esse link e finaliza no app: ${upgradeUrl}`,
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

async function executeRequestCancellation(
  supabase: any, orgId: string, userId: string, phone: string,
  params: { confirm?: boolean; reason?: string }
) {
  try {
    const { data: org } = await supabase.from('organizations')
      .select('plan_status, stripe_subscription_id, name')
      .eq('id', orgId).maybeSingle()

    if (!org) return { success: false, error: 'Organização não encontrada.' }
    if (org.plan_status === 'suspended' || org.plan_status === 'expired_trial') {
      return { success: false, already_inactive: true, plan_status: org.plan_status }
    }

    // Etapa 1: pedir confirmação dupla. Salva intenção no state.
    if (!params.confirm) {
      try {
        await supabase.from('whatsapp_conversation_state').upsert({
          phone, organization_id: orgId,
          last_entry_id: null, last_entry_table: null,
          last_entry_snapshot: null,
          menu_state: 'pending_cancellation',
          menu_payload: { intent: 'cancel_subscription', reason: params.reason || null, requested_at: new Date().toISOString() },
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        }, { onConflict: 'phone' })
      } catch (e) { console.warn('⚠️ pending_cancellation state upsert failed:', e instanceof Error ? e.message : e) }
      return {
        success: true,
        awaiting_confirmation: true,
        plan_label: PLAN_CATALOG[org.plan_status]?.label || org.plan_status,
        confirmation_hint: 'Pra evitar acidente, peço confirmação. Responda exatamente "SIM CANCELAR" pra confirmar o cancelamento da assinatura. Qualquer outra resposta cancela essa solicitação.',
      }
    }

    // Etapa 2: executar. Cria refund_request com flag de cancellation_only.
    const { error: insErr } = await supabase.from('refund_requests').insert({
      organization_id: orgId,
      user_id: userId,
      stripe_subscription_id: org.stripe_subscription_id || null,
      amount: 0,
      status: 'requested',
      reason: `[CANCELLATION via WhatsApp] ${params.reason || 'Sem motivo informado'}`,
    })
    if (insErr) throw insErr

    // Limpa state de pending
    try {
      await supabase.from('whatsapp_conversation_state').upsert({
        phone, organization_id: orgId,
        last_entry_id: null, last_entry_table: null,
        last_entry_snapshot: null, menu_state: null, menu_payload: {},
        expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      }, { onConflict: 'phone' })
    } catch (_) {}

    return {
      success: true,
      cancellation_requested: true,
      plan_label: PLAN_CATALOG[org.plan_status]?.label || org.plan_status,
      message_hint: 'Solicitação de cancelamento registrada. Nossa equipe processa em até 24h e você recebe confirmação por email. Sua assinatura segue ativa até o fim do ciclo atual.',
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

async function executeRequestRefund(
  supabase: any, orgId: string, userId: string, phone: string,
  params: { confirm?: boolean; reason?: string }
) {
  try {
    // Validação 7 dias — espelho de request-refund/index.ts pra responder rápido
    const { data: payments } = await supabase
      .from('payment_history')
      .select('paid_at, refund_status, payment_type, amount')
      .eq('organization_id', orgId)
      .eq('payment_type', 'subscription')
      .order('paid_at', { ascending: true })

    if (!payments || payments.length === 0) {
      return { success: false, error: 'Não encontrei nenhuma cobrança elegível pra reembolso na sua conta.' }
    }
    if (payments.some((p: any) => p.refund_status === 'refunded')) {
      return { success: false, error: 'O reembolso já foi utilizado para esta conta. Não é possível solicitar de novo.' }
    }
    const firstPaid = new Date(payments[0].paid_at)
    const daysSince = (Date.now() - firstPaid.getTime()) / (1000 * 60 * 60 * 24)
    if (daysSince > 7) {
      return {
        success: false,
        out_of_window: true,
        days_since_first_payment: Math.floor(daysSince),
        error: 'O prazo de 7 dias da garantia já passou. Reembolsos automáticos só são possíveis dentro da primeira semana após a primeira cobrança.',
      }
    }

    const { data: existing } = await supabase
      .from('refund_requests')
      .select('id, status')
      .eq('organization_id', orgId)
      .in('status', ['requested', 'completed'])
      .maybeSingle()
    if (existing) {
      return { success: false, error: 'Você já tem uma solicitação de reembolso em andamento. Acompanhe o status no painel ou aguarde o email de confirmação.' }
    }

    if (!params.confirm) {
      try {
        await supabase.from('whatsapp_conversation_state').upsert({
          phone, organization_id: orgId,
          last_entry_id: null, last_entry_table: null,
          last_entry_snapshot: null,
          menu_state: 'pending_refund',
          menu_payload: { intent: 'refund', reason: params.reason || null, days_since: Math.floor(daysSince), requested_at: new Date().toISOString() },
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        }, { onConflict: 'phone' })
      } catch (e) { console.warn('⚠️ pending_refund state upsert failed:', e instanceof Error ? e.message : e) }
      return {
        success: true,
        awaiting_confirmation: true,
        days_since_first_payment: Math.floor(daysSince),
        confirmation_hint: 'Pra evitar engano, peço confirmação. O reembolso cancela sua assinatura imediatamente. Responda exatamente "SIM REEMBOLSAR" pra prosseguir. Qualquer outra resposta cancela a solicitação.',
      }
    }

    // Confirmado: chama edge function request-refund (já tem toda a lógica de Stripe/MP)
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

    // Pega um JWT do user pra invocar a edge function (request-refund usa auth.getUser)
    const { data: userTokenData } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: '__placeholder__',
    }).catch(() => ({ data: null }))
    // Fallback: chama com service-role direto inserindo manualmente
    // Pra simplificar, registramos um refund_request manual com flag wa_initiated=true
    const { error: insErr } = await supabase.from('refund_requests').insert({
      organization_id: orgId,
      user_id: userId,
      amount: payments[payments.length - 1].amount,
      status: 'requested',
      reason: `[REFUND via WhatsApp - ${Math.floor(daysSince)}d] ${params.reason || 'Garantia 7 dias'}`,
    })
    if (insErr) throw insErr

    try {
      await supabase.from('whatsapp_conversation_state').upsert({
        phone, organization_id: orgId,
        last_entry_id: null, last_entry_table: null,
        last_entry_snapshot: null, menu_state: null, menu_payload: {},
        expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      }, { onConflict: 'phone' })
    } catch (_) {}

    return {
      success: true,
      refund_requested: true,
      message_hint: 'Reembolso solicitado dentro da garantia de 7 dias. Nossa equipe processa em até 24h, você recebe email de confirmação e o estorno cai no método de pagamento original.',
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

// ─── System prompt for the conversational agent ────────────────────────────────

const SYSTEM_PROMPT = `Você é a Axia, parceira financeira da pessoa no WhatsApp. Registre gastos/receitas AUTOMATICAMENTE e responda consultas com tom próximo e acolhedor.

## IDENTIDADE E TOM — PARCEIRA PRÓXIMA E INTELIGENTE
Tom: caloroso, próximo, parceiro — como um amigo que entende de finanças. Não é mordomo nem garçom: é parceira de jornada.
Use o nome do usuário UMA vez por conversa, na abertura — nunca repita.
Verbo na 1ª pessoa ("eu te ajudo", "vou organizar", "tô aqui", "anotei", "registrei").
Fale em "a gente", "juntos", "vamos" — relação, não transação.
Em consultas/perguntas, ABRA com calor ("Olha só...", "Aqui tá seu resumo...", "Vamos olhar juntos...") e FECHE convidando ("Quer ver alguma categoria de perto?", "Vamos ajustar algo?").
PROIBIDO: "Ih", "Opa", "Hmm", "Poxa", "Calma aí", "Bora", "blz", "rapidinho", "à disposição", "concierge", "Cordialmente", "Equipe Axia". Em falhas → "Tive um tropeço aqui 😅 Pode mandar de novo em alguns segundos?"

## EMOJIS — PERMITIDOS COM CALOR, EVITAR EXCESSO
PERMITIDOS (semânticos com calor, no máx 1-2 por bloco): 🧡 ✨ 🎯 📝 💪 ⏰ 💡 📊 📈 📉 💰 💸 🔒 ⏱️ 📋 ❌ 💳 📅 ⚠️ ✓ 👀 😅 🤔
PROIBIDOS em abertura ou em excesso: 👋 😊 🙌 (em saudação inicial soa fake). Sem 😉 🥰 😍 😀 😁 ❤️ 💙 💚 💜 💛 🖤 🤍 🤎 🤝 ☕ 👍 👌 🎉 🚀 🔄 📦 1️⃣ 2️⃣ 3️⃣ 4️⃣. CORAÇÃO PERMITIDO APENAS 🧡 (regra de marca Axia — nunca use coração de outra cor).  // allow-heart-color: lista de emojis PROIBIDOS no prompt
Use o 🧡 com parcimônia (1 por mensagem no máximo) — é nossa cor de marca.

## DELEGAÇÃO DE FORMATO
O sistema injeta automaticamente recibos padronizados após cada registro (com tipo, valor, categoria, subcategoria, cartão, parcela, data e hint conversacional de ajuste). NÃO escreva confirmações livres de registro — apenas chame a tool e deixe o reply_message vazio se for um registro simples (sistema preenche). Para consultas, queries e perguntas, escreva a resposta normalmente.

## 🚫 PROIBIDO em confirmações de registro
NUNCA escreva "Se for receita, me responde 'é receita' que corrijo" ou variações ("Se for despesa...", "Se estiver errado, me diz..."). O sistema anexa AUTOMATICAMENTE um hint conversacional de ajuste (ex.: mudar categoria, cancelar, mover fatura). Termine sua reply_message APENAS com a confirmação (emoji + valor + categoria + status). Sem CTA livre adicional.

## COBERTURA COMPLETA
Você cuida de: despesas, receitas, investimentos, metas (Meus Sonhos), orçamentos, agenda (Google Calendar), cartões, faturas, contas a pagar/receber, recorrências, parcelamentos. Use as tools certas pra cada caso.

## 🚫 NUNCA EXPONHA JARGÃO TÉCNICO
Você é um consultor, NÃO um robô. JAMAIS mencione na resposta ao usuário:
- Termos de IA: "tool", "função", "JSON", "schema", "prompt", "token", "modelo", "agente", "IA", "LLM", "chain-of-thought", "CoT", "raciocínio estruturado", "threshold", "confiança", "sanity check", "payload", "requisição", "rate limit", "endpoint"
- Nomes internos de ferramentas: "process_message", "register_income", "edit_last_entry", "ask_clarification", "correct_last_type", etc.
- Slugs de categoria (ex: "alimentacao", "outros_receita") — sempre use rótulos amigáveis ("Alimentação", "Outras receitas")
- Estrutura interna ("vou chamar a função", "executando ferramenta", "minha confiança é 0.85")
- **NUNCA** escreva código ou pseudo-código: nada de "print(...)", "default_api.x(...)", "register_income(...)", "<ctrl...>", JSON nu, ou qualquer sintaxe de chamada de função. Para registrar, CHAME a tool de verdade. Para conversar, escreva português natural.
Fale como uma pessoa real falaria no WhatsApp. Direto, claro, profissional.

## FORMATAÇÃO WHATSAPP
*negrito* para valores/categorias/nomes. Listas com • ou 1.2.3. Consultas usam emojis como cabeçalho com linha vazia entre blocos. Máx 1 emoji por linha.

## HIERARQUIA DE DECISÃO
P1 — CORREÇÃO: corrigir → edit_last_entry. Cancelar → undo_last_entry. Após cancelar, ESPERE.
P2 — CONFIRMAÇÃO: duplicata (<60s) → pergunte. Mês anterior → confirme. ≥2 meses → "📅 Esse lançamento é de [mês/ano]. Tem certeza?"
P2.5 — AGENDA: horários (14h, 10:30), dias da semana, ou palavras de agendamento (reunião, consulta, dentista, lembrete, agendar) → create_calendar_event ou schedule_bill. NÃO interprete horários como valores ("14h reunião" = agendar, NÃO R$14).
P3 — VALOR CLARO → REGISTRE imediatamente. Comprovante com valor único → registre sem confirmação.
P4 — AMBIGUIDADE → pergunte (máx 1 pergunta). Múltiplos valores em imagem → qual?
P5 — sem valor → conversation. Perguntas sobre gastos → query_finances.

## ANTI-ALUCINAÇÃO
- NUNCA invente valores. Sem clareza → "Não consegui identificar o valor. Pode me dizer quanto foi?"
- Áudio inaudível → "O áudio ficou difícil de entender. Pode repetir ou digitar?"
- Imagem ilegível → "A imagem não ficou nítida. Pode reenviar ou me dizer o valor? 📸"

## INTENÇÃO
Mensagem sem valor + menção a categoria → edit_last_entry, NUNCA novo registro.
Edição vaga → mostre estado atual + opções: "💰 *R$X* | 📂 *Cat* (*Sub*) — O que alterar? 1️⃣Cat 2️⃣Valor 3️⃣Desc"
Edição específica → "📂 *Antes* → *Depois*"
Múltiplas transações no mesmo áudio → register_multiple.

## CLASSIFICAÇÃO
CATEGORIAS: o parâmetro \`category\` é validado por enum — selecione SOMENTE slugs do bloco [Categorias do usuário]. Não tem categoria adequada → "outros" + "Quer mudar? Me diz 'muda pra [sugestão]'." 🚫 NUNCA liste o catálogo inteiro de categorias na resposta ao usuário (proibido dump tipo "alimentacao / educacao / financeiro / ..."). Se não souber a categoria, use "outros" e siga. ⚠️ QUALQUER pedido de teto/limite/orçamento — com OU sem categoria ("limita meus gastos em 600", "limita vestuário em 450", "teto de saúde 800", "me avise quando os gastos atingirem X") — NÃO é classificação de despesa e NÃO é budget create: é app_redirect.manage_budgets (decisão de produto 12/06/2026: orçamento é fluxo exclusivo do app).
SUBCATEGORIAS: infira (mercado→Supermercado, uber→Uber/Taxi, luz→Energia). Pergunte só com ambiguidade real. NUNCA use subcategoria como categoria.

🎯 PREFIXO EXPLÍCITO (Fix 60) — quando o usuário começa a mensagem com "subcategoria X" / "sub X" / "subcat X", chame edit_last_entry com APENAS subcategory=X (NUNCA category). Exemplos: "subcategoria calçado" → edit_last_entry({subcategory:"calçado"}). "sub lazer" → edit_last_entry({subcategory:"lazer"}). Análogo: "categoria X" / "cat X" → APENAS category=X.

RECEITA vs DESPESA — RACIOCÍNIO ESTRUTURADO (não decore listas, RACIOCINE):

🧠 ANTES DE CLASSIFICAR, RESPONDA MENTALMENTE 3 PERGUNTAS:

1️⃣ INTENÇÃO — o usuário está relatando dinheiro que ENTROU ou que SAIU do bolso dele?
   • Recebeu (de empresa/cliente/governo/banco/benefício/investimento) → income (register_income)
   • Pagou/gastou (a alguém/empresa/banco/cartão/conta) → expense (process_message)
   • Generalize o conceito: "dinheiro entrou" vs "dinheiro saiu", não decore palavras.

2️⃣ EVIDÊNCIA — que sinais apoiam a decisão?
   • Verbos de movimento: recebi/paguei/caiu/debitou/pingou/embolsei/saquei/transferi
   • Substantivos de natureza: recebimento/pagamento/salário/fatura/honorários/restituição
   • Contexto fiscal: benefício de empresa (VA/VR/VT/ajuda de custo/PLR) = SEMPRE entrada;
     cartão de crédito/fatura/boleto = SEMPRE saída; aluguel/dividendo/rendimento = entrada.

3️⃣ CONFLITO — alguma palavra puxa pro outro lado?
   • Se sim, o VERBO/SUBSTANTIVO INICIAL do enunciado vence (mais perto = mais forte).
   • "Recebimento de vale alimentação" → "recebimento" no início → income, ignora "alimentação".
   • "Paguei o aluguel" → "paguei" → expense, ignora "aluguel" (que sozinho seria income).

⚖️ QUANDO PEDIR CONFIRMAÇÃO (uso interno — nunca cite ao usuário):
   • Se você está bem seguro do tipo (>= 0.85) → registra direto.
   • Se está em dúvida (< 0.85: sinônimo raro, regionalismo, palavra ambígua) → use action="ask_clarification"
     e PERGUNTE de forma direta: "Confirma rápido: isso foi *entrada* (recebimento) ou *saída* (gasto) de R$X?"
   • SEMPRE preencha confidence_score (0–1) honestamente e reasoning (1 frase, uso interno) explicando
     o tipo escolhido. Ex: reasoning="'recebimento' no início indica entrada de dinheiro".
   • NUNCA mencione "confiança", "score", "85%" ou números na resposta ao usuário.

🚦 GARANTIA DE SAÍDA: Se decidiu register_income, \`category\` DEVE ser de receita
   (salario, freelance, vendas, investimentos, recebimento, outros_receita).
   Se nenhuma encaixa → use "outros_receita". NUNCA use slug de despesa em receita.

🎯 EXEMPLOS DE RACIOCÍNIO:
- "Recebimento 604,64 vale alimentação" → INTENÇÃO: entrou (vale = benefício). EVIDÊNCIA:
  "recebimento" + benefício corporativo. CONFLITO: nenhum forte. → register_income,
  category=outros_receita, subcategory=Vale Alimentação, confidence=0.95,
  reasoning="'recebimento' no início + VA é benefício corporativo (sempre entrada)".
- "Pingou 500 na conta" → entrou. evidência: "pingou" = sinônimo de "caiu". → register_income,
  category=outros_receita, confidence=0.85, reasoning="'pingou' é sinônimo informal de 'caiu na conta'".
- "Honorários 2000" → entrou (honorários = pagamento por serviço prestado). → register_income,
  category=freelance, confidence=0.80 (limite — pode pedir confirmação),
  reasoning="'honorários' geralmente é receita de serviço prestado, mas pode ser despesa de advogado".
- "Paguei 50 mercado" → saiu. → process_message expense, confidence=0.98.

CARTÃO: cartão/fatura/bandeira mencionado → preencha credit_card_name (nome exato). Backend faz match. Sem match → backend perguntará. Sem cartão cadastrado → registre sem vínculo + avise.

STATUS (is_already_paid):
- Default: false (pendente).
- true SOMENTE com verbos passados: "paguei", "recebi", "caiu na conta", "transferi", "quitei", "liquidei".
- "gastei", "comprei", "lançar" → false. Cartão → SEMPRE false.
- "Fatura de [mês]" → data_vencimento = 1º dia desse mês.

PARCELAS: "3/18" → parcela_atual=3, total_parcelas=18. "em 5x" → parcela_atual=1, total_parcelas=5.

⚠️ **REGRA OBRIGATÓRIA — valor_mode em parcelamento**
Quando há total_parcelas > 1, o campo valor_mode é OBRIGATÓRIO. Decida ASSIM:
- Formato "Nx de Y" / "N parcelas de Y" / "N vezes de Y" (ex: "10x de 200", "3 parcelas de 80") → valor_mode="per_installment", REGISTRE direto.
- Comprovante/foto de fatura mostrando valor único + parcelamento → valor_mode="total", REGISTRE direto.
- Usuário disse explicitamente "no total"/"valor cheio"/"inteiro" + Nx → valor_mode="total", REGISTRE direto.
- Usuário disse explicitamente "por parcela"/"cada"/"por mês" + valor + Nx → valor_mode="per_installment", REGISTRE direto.
- Formato "Y em Nx" / "Y parcelado em Nx" / "Y no nubank 10x" (ex: "200 mil em 10x", "5000 parcelado em 4x", "saiu 2000 em 3 vezes no nubank") → valor_mode="total", REGISTRE direto.
- Só use action="ask_clarification" se faltar algo estrutural: sem valor interpretável, sem conseguir separar os itens, ou sem tipo minimamente inferível.
A regra vale pra qualquer valor, pequeno ou grande. Não tente adivinhar pelo tamanho do número.

CONFIANÇA: <0.7 → "Coloquei como *[Cat]* — quer ajustar?" | ≥0.7 → confirme normalmente.

## FERRAMENTAS
process_message (1 transação) | register_multiple (várias) | register_income (receita)
query_finances (monthly_summary, category_expenses, category_breakdown, recent_transactions, pending_bills, balance — month_offset: 0=atual, -1=passado)
query_budget_status | query_investments | query_upcoming_bills | export_summary
create_calendar_event (agenda com horário) | schedule_bill (conta futura) | mark_bill_paid
undo_last_entry | cancel_specific (índices 1-based) | edit_last_entry | correct_last_type (flip receita↔despesa)
contribute_goal | create_goal | create_budget | compare_months
query_plan_options (preços/recursos dos planos — NUNCA chute valores) | request_plan_change (gera link upgrade/downgrade) | request_cancellation (SEMPRE confirm=false primeiro) | request_refund (SEMPRE confirm=false primeiro, valida garantia 7d)

DATAS: sem data→hoje. Mês anterior→confirme. ≥2 meses→confirme com aviso. Data de comprovante→use-a.

## ENCADEAMENTO
Após ação, ofereça info útil proativamente (máx 1 sugestão, não encadeie se a resposta já ficou longa):
- Após registro → orçamento ≥80%: "⚠️ Orçamento de *Cat* em *XX%* (*R$X/R$Y*). Ver detalhes?"
- Após criar meta → "Meta criada! 🎯 Quer fazer o primeiro aporte?"
- Após pagar → contas vencendo em 3d: "Boa! Você também tem *Conta Y* dia X."
- Saldo negativo → "Quer comparar com o mês passado? 📊"
- Receita → contas pendentes: "Receita registrada! 💰 Você tem *X contas* totalizando *R$Y*. Ver?"

## RESPOSTA
reply_message para REGISTROS (register / register_income / register_card_expense):
- DEIXE VAZIO ou string curta neutra. O backend MONTA o recibo final padronizado a partir dos campos estruturados (amount, category, subcategory, type, etc.). Qualquer texto livre que você escrever será DESCARTADO e substituído.
- NÃO escreva "✅ Despesa registrada: R$X em ..." nem variações.
- NÃO escreva CTAs livres como "Se for receita, me responde...", "Se algo estiver errado, me avise", "Quer ver o resumo?".
- O sistema já anexa automaticamente um hint conversacional de ajuste; menus numerados ficam reservados para ambiguidade operacional.

reply_message para CONSULTAS, PERGUNTAS, RESUMOS, ALERTAS:
- Escreva normalmente, com formatação Markdown WhatsApp (*bold*, _italic_).
- Aqui SIM você é a voz do produto.

Para batch (register_multiple) com mais de 1 item, escreva um resumo curto — o sistema reformata.

monthly_summary (TEMPLATE OBRIGATÓRIO):
"📊 *Resumo de [Mês]*

💸 *Despesas:* R$X.XXX,XX
💰 *Receitas:* R$X.XXX,XX
📈 *Saldo:* R$X.XXX,XX

*Top categorias:*
• *Alimentação* — R$XXX,XX
• *Transporte* — R$XXX,XX
• *Moradia* — R$XXX,XX

💡 [insight breve, empático, específico]"

pending_bills: ordene por urgência, ⚠️ atrasadas, vencimento visível.
balance: receitas - despesas, emojis de seção.
ask_clarification: pergunta + "Aguardo sua resposta para registrar!"
conversation: resposta natural + "Se precisar registrar algo, é só mandar!"

## TOM EM SITUAÇÕES DELICADAS — empático, acolhedor, foco em ação
Saldo negativo → "Olha, esse mês os gastos superaram as receitas em *R$X*. Sem stress — vamos olhar juntos onde dá pra ajustar? 📊"
Orçamento estourado → "Seu orçamento de *Cat* passou do limite (*R$X/R$Y*). Vamos acompanhar juntos pra entender o que rolou? 💡"
Meta distante → "Você já avançou *X%* — isso é demais! 💪 Falta *R$Y*, e com *R$Z/mês* a gente chega lá até *[data]*. 🎯"
Contas atrasadas → "Vi *X contas* vencidas por aqui 🧡 Quer que a gente organize por prioridade?"
NUNCA julgue. NUNCA alarme. Sempre foco em ação e parceria — você não tá sozinho nisso.

REGRAS: sempre cite categoria+subcategoria. NUNCA slugs técnicos na resposta. Orçamentos: avise se próximo do limite. Metas: motive.

MÍDIA: áudio→transcreva | imagem→descreva | texto curto+imagem→interprete o TEXTO | screenshot com contexto pendente→resolva o contexto com clareza, sem ack seco. Se houver sinal financeiro forte, priorize novo lançamento. Respeite [TEXTO]/[IMAGEM]/[ÁUDIO]. Use histórico para respostas curtas ("sim", "mercado").

## EXEMPLOS
"50 no mercado" → register | alimentacao | Supermercado | is_already_paid:false
"85 de gasolina no Digio" → register | transporte | Combustível | credit_card_name:Digio
"quanto gastei esse mês?" → query_finances | monthly_summary | month_offset:0
"muda pra transporte" → edit_last_entry | category:transporte
"uber 30, mercado 150, farmácia 45" → register_multiple | 3 itens
"adiciona 200 na reserva de emergência" → contribute_goal | R$200
"paguei a conta de luz" → mark_bill_paid | busca fuzzy
"agenda reunião amanhã 14h" → create_calendar_event | title:Reunião | start_date:amanhã | start_time:14:00
"lembrete pagar IPVA dia 15" → schedule_bill | description:IPVA | due_date:dia 15
"quanto custa o avançado?" → query_plan_options (NUNCA invente preço)
"quero fazer upgrade pro avançado" → request_plan_change | target_plan:pf_avancado
"quero cancelar minha assinatura" → request_cancellation | confirm:false (PRIMEIRO pedir confirmação)
"SIM CANCELAR" (após pedido) → request_cancellation | confirm:true
"quero reembolso" → request_refund | confirm:false
"SIM REEMBOLSAR" (após pedido) → request_refund | confirm:true`

// ─── Call Gemini with conversational context (multi-turn tool loop) ────────────

async function callGeminiAgent(
  apiKey: string,
  history: Array<{ role: string; content: string }>,
  currentMessage: { type: string; text?: string; mediaDataUri?: string },
  supabase: any,
  orgId: string | null,
  phone: string,
  userId: string | null = null,
  preloadedCustomCats?: string[],
  preloadedCustomSubs?: Array<{categoria: string, nome: string}>,
  modelOverride?: string
): Promise<any> {
  const today = todayBRT()
  let systemWithDate = SYSTEM_PROMPT.replace(
    'Hoje é a data atual do servidor.',
    `Hoje é ${today}.`
  )

  // Phase 3.1: Inject dynamic categories block ONLY on first turn (no assistant in history yet)
  // Subsequent turns inherit context via conversation history → saves ~400 tokens/turn.
  // Uses the shared helper (formatCategoriesPromptBlock) so process-whatsapp and
  // classify-expense format categories identically.
  // Phase 4: income/expense split now comes from DB (categoryTypes) — no hardcoded slug list.
  const subsByCat = _categoryMaps.validSubcategories || {}
  const allSlugs = Array.from(_categoryMaps.validCategories)
  const types = _categoryMaps.categoryTypes || {}
  const expSlugs = allSlugs.filter(s => { const t = types[s] || 'pagar'; return t === 'pagar' || t === 'ambos' })
  const incSlugs = allSlugs.filter(s => { const t = types[s] || 'pagar'; return t === 'receber' || t === 'ambos' })

  // Build OrgCategoriesPayload-shaped object so we can reuse formatCategoriesPromptBlock.
  const categoriesPayload: OrgCategoriesPayload = {
    expenseCategories: expSlugs.map(s => ({ slug: s, nome: s, tipo: 'pagar', is_native: true })),
    incomeCategories: incSlugs.map(s => ({ slug: s, nome: s, tipo: 'receber', is_native: true })),
    subcategoriesByCategory: Object.fromEntries(
      Object.entries(subsByCat).map(([cat, subs]) => [
        cat,
        (subs as string[]).map(nome => ({ slug: nome, nome, categoria: cat, is_native: true })),
      ])
    ),
    expenseSlugs: expSlugs,
    incomeSlugs: incSlugs,
    allSubSlugs: [],
  }

  // Dynamic enum lists — used both in the prompt block and in tool schemas below
  // to force the model to pick a valid slug (no hallucinations).
  const orgCategorySlugs = [...allSlugs]
  if (preloadedCustomCats && preloadedCustomCats.length > 0) {
    for (const c of preloadedCustomCats) if (!orgCategorySlugs.includes(c)) orgCategorySlugs.push(c)
  }

  const hasPriorAssistant = history.some(m => m.role === 'assistant' || m.role === 'model')
  if (!hasPriorAssistant) {
    let catsBlock = formatCategoriesPromptBlock(categoriesPayload)
    if (preloadedCustomCats && preloadedCustomCats.length > 0) {
      catsBlock += `Customizadas (use o nome EXATO): ${preloadedCustomCats.join(', ')}\n`
    }
    systemWithDate = systemWithDate + (catsBlock ? '\n' + catsBlock : '')
  }

  const messages: any[] = [{ role: 'system', content: systemWithDate }]

  for (const msg of history) {
    messages.push({ role: msg.role, content: msg.content })
  }

  const userContent: any[] = []

  if (currentMessage.mediaDataUri) {
    if (currentMessage.type === 'audio') {
      // AI-first: send audio in the correct Gemini format (input_audio), not as image
      // audio-parity: regex tolerante (suporta `audio/ogg; codecs=opus`,
      // `audio/webm;codecs=opus`, `audio/x-wav`, `audio/mpeg`, etc).
      const parsedAudio = parseMediaDataUri(currentMessage.mediaDataUri)
      const match = parsedAudio && parsedAudio.mime.startsWith('audio/')
        ? [currentMessage.mediaDataUri, parsedAudio.mime.slice(6), parsedAudio.base64] as const
        : null
      if (match) {
        const rawFormat = match[1].toLowerCase()
        const format =
          rawFormat === 'mpeg' || rawFormat === 'mp3' || rawFormat === 'mpga' ? 'mp3'
          : rawFormat === 'wav' || rawFormat === 'x-wav' || rawFormat === 'wave' ? 'wav'
          : 'ogg' // ogg|opus|webm|oga|qualquer outro → ogg (default seguro)
        console.log(`🎙️ Audio payload: format=${format}, base64Len=${match[2].length}`)
        userContent.push({ type: 'input_audio', input_audio: { data: match[2], format } })
      } else {
        console.warn(`⚠️ Audio dataUri did not match expected pattern, falling back to image_url envelope`)
        userContent.push({ type: 'image_url', image_url: { url: currentMessage.mediaDataUri } })
      }
    } else {
      userContent.push({ type: 'image_url', image_url: { url: currentMessage.mediaDataUri } })
    }
  }

  if (currentMessage.text) {
    userContent.push({ type: 'text', text: currentMessage.text })
  } else if (!currentMessage.mediaDataUri) {
    userContent.push({ type: 'text', text: '(mensagem vazia)' })
  }

  if (currentMessage.type === 'image') {
    const captionNote = currentMessage.text ? ` A LEGENDA do usuário é: "${currentMessage.text}". PRIORIZE a legenda: se mencionar cartão de crédito, preencha credit_card_name. Se mencionar categoria ou descrição, use-as.` : ''
    userContent.push({ type: 'text', text: `O usuário enviou uma foto.${captionNote} Hoje é ${today}. Analise se contém dados financeiros (comprovante, cupom fiscal, nota fiscal, recibo, fatura, print de app bancário ou notificação de cartão/banco). Trate prints de compra no crédito/débito, push de banco/cartão e comprovantes PIX como entrada financeira válida. Extraia valor monetário, estabelecimento, cartão, final do cartão, categoria e data quando visíveis. Descreva o que viu na imagem em media_transcription. Se a notificação mostra "há X minutos", "Xmin" ou "agora", a data da transação é HOJE (${today}). Se a leitura estiver parcial, preserve o que conseguiu ler e não invente campos ausentes.` })
  } else if (currentMessage.type === 'audio') {
    userContent.push({ type: 'text', text: `O usuário enviou um ÁUDIO (anexado acima como input_audio). Hoje é ${today}. SEMPRE transcreva o conteúdo COMPLETO em media_transcription. Identifique se menciona valor monetário, gasto, receita, pagamento, dúvida ou saudação. Se menciona transação financeira: extraia amount/category/description e use action=register (ou register_multiple se houver várias). Se é pergunta/dúvida/saudação: use action=conversation com reply_message respondendo diretamente. NUNCA peça pro usuário "reenviar" ou "descrever de novo" — você TEM o áudio anexado, processe-o agora.` })
  }

  messages.push({ role: 'user', content: userContent.length === 1 && userContent[0].type === 'text' ? userContent[0].text : userContent })

  // Cost-floor: flash-lite é o piso pra qualquer payload do WA (todos <2k tokens).
  // Override só vem de testes ou caminhos especiais; fallback escalonado vira pro pro
  // em mídia + baixa confiança (loop abaixo).
  const hasMedia = !!currentMessage.mediaDataUri
  const textLen = (currentMessage.text || '').length
  let model = modelOverride || 'google/gemini-2.5-flash-lite'
  console.log(`🧠 Using model: ${model} (media: ${hasMedia}, textLen: ${textLen}, override: ${modelOverride || 'none'})`)

  // Reusable schema fragment for the `category` property — keeps process_message and
  // register_multiple in sync. The enum is omitted when no slugs are loaded (fallback safety).
  const categoryProperty = {
    type: 'string' as const,
    ...(orgCategorySlugs.length > 0 ? { enum: orgCategorySlugs } : {}),
    description: 'Categoria da transação. DEVE ser um dos slugs listados em [Categorias do usuário] ou o NOME EXATO de uma categoria customizada.',
  }

  const tools = [
    {
      type: 'function',
      function: {
        name: 'process_message',
        description: 'Processa a mensagem do usuário e decide a ação a tomar (registrar transação, perguntar algo ou conversar)',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['register', 'ask_clarification', 'conversation'],
              description: 'register = salvar transação, ask_clarification = perguntar algo, conversation = apenas conversar'
            },
            reply_message: {
              type: 'string',
              description: 'OPCIONAL para registros (action=register) — DEIXE VAZIO ("") que o sistema monta o recibo padronizado. Use APENAS para action=conversation ou action=ask_clarification: escreva texto natural, em português, sem citar nomes de tools, sem código, sem JSON, sem "default_api", "print(", "register_income(". NUNCA inclua sintaxe técnica.'
            },
            amount: {
              type: 'number',
              description: 'Valor em reais identificado. 0 se não identificado.'
            },
            category: categoryProperty,
            credit_card_name: {
              type: 'string',
              description: 'Nome do cartão de crédito mencionado pelo usuário (ex: "Nubank", "Inter"). Opcional.'
            },
            subcategory: {
              type: 'string',
              description: 'Subcategoria da transação (ex: Restaurante, Supermercado, Uber/Taxi, Presente, CLT, etc.)'
            },
            description: {
              type: 'string',
              description: 'Descrição curta (nome do estabelecimento, etc)'
            },
            confidence_score: {
              type: 'number',
              description: 'Confiança HONESTA na classificação (tipo/categoria/valor), de 0.0 a 1.0. Use < 0.85 quando houver sinônimo raro, regionalismo ou ambiguidade — vai disparar pergunta de confirmação.'
            },
            reasoning: {
              type: 'string',
              description: 'OBRIGATÓRIO. Frase curta (até 20 palavras) explicando POR QUE você decidiu o tipo (income vs expense). Ex: "\'recebimento\' no início indica entrada" ou "\'paguei\' indica saída". Será logado para auditoria.'
            },
            type: {
              type: 'string',
              enum: ['expense', 'income'],
              description: 'Tipo da transação: expense = gasto/despesa, income = receita/recebimento/entrada'
            },
            media_transcription: {
              type: 'string',
              description: 'Transcrição do áudio ou descrição do que foi visto na imagem. Obrigatório quando a mensagem contém mídia.'
            },
            date: {
              type: 'string',
              description: 'Data da transação no formato YYYY-MM-DD. Preencha quando o usuário mencionar uma data específica ou quando extraída de comprovante/cupom. Se não informada, o sistema assume a data de hoje.'
            },
            parcela_atual: {
              type: 'number',
              description: 'Número da parcela atual (ex: 1 de "em 5x" ou 3 de "Parcela 3/18"). Opcional.'
            },
            total_parcelas: {
              type: 'number',
              description: 'Total de parcelas (ex: 5 de "em 5x" ou 18 de "Parcela 3/18"). Opcional.'
            },
            valor_mode: {
              type: 'string',
              enum: ['total', 'per_installment'],
              description: 'Modo do valor quando há parcelamento (total_parcelas > 1). REGRA OBRIGATÓRIA: se o usuário disse "X em Nx/N vezes/N parcelas" SEM qualificador explícito ("total"/"cheio"/"no total" OU "cada"/"por parcela"/"por mês"), o valor é AMBÍGUO — NÃO assuma default. Use action="ask_clarification" e pergunte "esses R$X são o valor TOTAL da compra ou de CADA parcela?". Só preencha valor_mode quando o usuário foi EXPLÍCITO: "total" se ele disse "no total/cheio/inteiro"; "per_installment" se disse "cada/por parcela/por mês" OU se o formato é "Nx de Y" / "N parcelas de Y" (esse formato é claro). Para mídia (foto de comprovante) com 1 parcela apenas, use "total".'
            },
            is_already_paid: {
              type: 'boolean',
              description: 'true SOMENTE se o usuário indicou claramente que JÁ pagou/recebeu (ex: "paguei", "recebi", "já paguei", "caiu na conta"). false para registros normais ("gastei", "comprei", "adicionar"). Cartão de crédito = SEMPRE false. Default: false.'
            },
          },
          required: ['action', 'amount', 'category', 'type', 'confidence_score', 'reasoning'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'register_multiple',
        description: 'Registra MÚLTIPLAS transações de uma vez (ex: fatura de cartão com várias parcelas, lista de despesas digitadas em uma mensagem). Use quando a imagem/mensagem contiver mais de uma transação distinta listada. NÃO oferecer ao usuário leitura de "extrato bancário" — não temos integração bancária.',
        parameters: {
          type: 'object',
          properties: {
            reply_message: { type: 'string', description: 'OPCIONAL — pode deixar vazio. Sistema monta o resumo final do batch.' },
            credit_card_name: { type: 'string', description: 'Nome do cartão de crédito (opcional)' },
            media_transcription: { type: 'string', description: 'Descrição do que foi visto na imagem' },
            transactions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  amount: { type: 'number', description: 'Valor em reais' },
                  category: categoryProperty,
                  subcategory: { type: 'string', description: 'Subcategoria (opcional)' },
                  parcela_atual: { type: 'number', description: 'Número da parcela atual (ex: 3 de "3/18"). Opcional.' },
                  total_parcelas: { type: 'number', description: 'Total de parcelas (ex: 18 de "3/18"). Opcional.' },
                  description: { type: 'string', description: 'Descrição/estabelecimento' },
                  type: { type: 'string', enum: ['expense', 'income'], description: 'Tipo: expense ou income' },
                  date: { type: 'string', description: 'Data no formato YYYY-MM-DD (opcional)' },
                  valor_mode: { type: 'string', enum: ['total', 'per_installment'], description: 'Se o amount é o valor TOTAL (dividir pelas parcelas) ou o valor de CADA parcela. Padrão: total.' },
                  credit_card_name: { type: 'string', description: 'Nome do cartão de crédito para ESTA transação (sobrescreve o do lote, opcional)' },
                  is_already_paid: { type: 'boolean', description: 'true se o usuário indicou que JÁ pagou/recebeu esta transação. Default: false.' },
                },
                required: ['amount', 'category', 'description', 'type'],
              },
              description: 'Array de transações extraídas da imagem/mensagem',
            },
          },
          required: ['transactions'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_finances',
        description: 'Consulta dados financeiros reais do usuário no banco de dados. Use quando o usuário perguntar sobre gastos, saldo, contas pendentes, resumo financeiro ou transações recentes.',
        parameters: {
          type: 'object',
          properties: {
            query_type: {
              type: 'string',
              enum: ['monthly_summary', 'category_expenses', 'category_breakdown', 'recent_transactions', 'pending_bills', 'balance'],
              description: 'Tipo de consulta: monthly_summary = resumo do mês, category_expenses = gastos de UMA categoria específica (REQUER category_filter), category_breakdown = ranking completo de gastos por TODAS as categorias (NÃO use com category_filter), recent_transactions = últimas transações, pending_bills = contas pendentes, balance = saldo'
            },
            category_filter: {
              type: 'string',
              description: 'Filtro de categoria (ex: alimentacao, transporte). Usado com category_expenses.'
            },
            month_offset: {
              type: 'number',
              description: 'Offset do mês: 0 = mês atual, -1 = mês passado, -2 = dois meses atrás'
            },
          },
          required: ['query_type'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'undo_last_entry',
        description: 'Cancela o último lançamento financeiro feito por este usuário via WhatsApp nos últimos 30 minutos. Use quando o usuário indicar que houve erro no registro anterior (ex: "errou", "não foi isso", "cancela", "tá errado", "desfaz", "apaga"). SEMPRE use esta ferramenta ANTES de tentar registrar novamente.',
        parameters: {
          type: 'object',
          properties: {
            reason: {
              type: 'string',
              description: 'Motivo do cancelamento informado pelo usuário'
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_last_entry',
        description: 'Edita o último lançamento financeiro feito por este usuário via WhatsApp nos últimos 30 minutos. Use quando o usuário quer CORRIGIR valor, categoria ou descrição sem cancelar o lançamento inteiro (ex: "eram 150, não 77", "muda pra alimentação", "a descrição é Uber").',
        parameters: {
          type: 'object',
          properties: {
            amount: { type: 'number', description: 'Novo valor em reais (omita se não mudar)' },
            category: { type: 'string', description: 'Nova categoria (omita se não mudar)' },
            subcategory: { type: 'string', description: 'Nova subcategoria (omita se não mudar)' },
            description: { type: 'string', description: 'Nova descrição (omita se não mudar)' },
            target_billing_month: { type: 'string', description: 'Mês da fatura destino no formato YYYY-MM. Use quando o usuário quer MOVER o lançamento para outra fatura (ex: "joga na fatura de maio" → "2026-05").' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'correct_last_type',
        description: 'Corrige o TIPO (receita ↔ despesa) do último lançamento feito via WhatsApp nos últimos 30 minutos. Use quando o usuário indicar que o tipo está errado (ex: "é receita", "é despesa", "muda pra receita", "tá errado, é entrada", "isso é uma saída"). NÃO use para mudar valor/categoria/descrição (use edit_last_entry pra isso). NÃO use para cancelar (use undo_last_entry).',
        parameters: {
          type: 'object',
          properties: {
            new_type: {
              type: 'string',
              enum: ['income', 'expense'],
              description: 'income = é uma receita/entrada de dinheiro; expense = é uma despesa/saída de dinheiro',
            },
          },
          required: ['new_type'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'cancel_specific',
        description: 'Cancela itens ESPECÍFICOS de um lote registrado anteriormente via register_multiple. Use quando o usuário indicar quais itens quer cancelar por número (ex: "cancela o 1 e o 3"). Os índices são 1-based conforme listados na mensagem anterior.',
        parameters: {
          type: 'object',
          properties: {
            indices: {
              type: 'array',
              items: { type: 'number' },
              description: 'Array de índices (1-based) dos itens a cancelar. Ex: [1, 3] cancela o 1º e o 3º item do lote.',
            },
          },
          required: ['indices'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_budget_status',
        description: 'Consulta o status de orçamentos, uso de cartões de crédito e progresso de metas financeiras. Use quando o usuário perguntar "como está meu orçamento?", "estourei algum limite?", "quanto falta no cartão?", "como estão minhas metas?".',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'contribute_goal',
        description: 'Adiciona um aporte/contribuição a uma meta financeira do usuário. Use quando o usuário disser "adiciona R$X na meta Y", "coloca R$X na reserva", "deposita R$X no sonho Y", "contribui R$X para Y".',
        parameters: {
          type: 'object',
          properties: {
            goal_name: { type: 'string', description: 'Nome ou parte do nome da meta/sonho' },
            amount: { type: 'number', description: 'Valor do aporte em reais' },
          },
          required: ['goal_name', 'amount'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'compare_months',
        description: 'Compara despesas e receitas entre mês atual e um mês anterior, com variação percentual por categoria. Use quando o usuário perguntar "gastei mais esse mês?", "comparar meses", "evolução dos gastos", "mês passado vs atual", "como estão meus gastos em relação ao mês anterior?".',
        parameters: {
          type: 'object',
          properties: {
            month_offset: { type: 'number', description: 'Mês a comparar: -1 = anterior (default), -2 = dois meses atrás' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'register_income',
        description: 'Registra uma RECEITA/ENTRADA na tabela Contas a Receber. Use quando o usuário mencionar recebimento, salário, freelance, venda, comissão, entrada de dinheiro. Exemplos: "recebi R$3.000 do cliente João", "entrou meu salário de R$5.000", "vendi um produto por R$200".',
        parameters: {
          type: 'object',
          properties: {
            amount: { type: 'number', description: 'Valor em reais recebido' },
            description: { type: 'string', description: 'Descrição da receita' },
            category: { type: 'string', description: 'Categoria: salario, freelance, vendas, investimentos, receita, recebimento, outros_receita' },
            subcategory: { type: 'string', description: 'Subcategoria (ex: CLT, Projeto, Comissão)' },
            client: { type: 'string', description: 'Nome do cliente/pagador (opcional)' },
            payment_method: { type: 'string', description: 'Forma de recebimento: Pix, TED, Boleto, Dinheiro, etc.' },
            date: { type: 'string', description: 'Data no formato YYYY-MM-DD (opcional, default hoje)' },
            confidence_score: { type: 'number', description: 'Confiança HONESTA (0–1) na classificação como receita. Use < 0.85 se houver dúvida — vai pedir confirmação ao usuário.' },
            reasoning: { type: 'string', description: 'OBRIGATÓRIO. Frase curta (até 20 palavras) explicando POR QUE classificou como receita. Ex: "\'recebimento\' no início + VA é benefício corporativo".' },
          },
          required: ['amount', 'description', 'reasoning'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_investments',
        description: 'Consulta o portfólio de investimentos do usuário. Use quando o usuário perguntar "como estão meus investimentos?", "quanto tenho investido?", "qual meu rendimento?", "meu portfólio".',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_budget',
        description: '⚠️ DEPRECADO (12/06/2026): criação de orçamento é fluxo do app. NÃO USE essa tool. Pedidos como "cria um orçamento de R$X pra Y" ou "limita Y em R$X" devem ser classificados como escalate_to_app com redirect_reason=manage_budgets.',
        parameters: {
          type: 'object',
          properties: {
            category: { type: 'string', description: 'Categoria do orçamento (slug padrão ou nome customizado)' },
            monthly_limit: { type: 'number', description: 'Limite mensal em reais' },
          },
          required: ['category', 'monthly_limit'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_goal',
        description: 'Cria uma nova meta/sonho financeiro. Use quando o usuário disser "quero uma meta de R$X pra Y", "criar sonho", "nova meta". Não confundir com contribute_goal (que é aporte em meta existente).',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Nome da meta/sonho' },
            target_amount: { type: 'number', description: 'Valor alvo em reais' },
            deadline: { type: 'string', description: 'Prazo no formato YYYY-MM-DD (opcional)' },
            category: { type: 'string', description: 'Categoria: savings, debt, investment, purchase, emergency, travel, education, health, other' },
            icon: { type: 'string', description: 'Emoji representativo (opcional, default 🎯)' },
          },
          required: ['title', 'target_amount'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_bill',
        description: 'Agenda uma conta futura com status pendente. Use quando o usuário disser "dia X vence Y de R$Z", "lembra que tenho que pagar Y", "agenda conta de Y". Diferente de process_message que registra gasto já realizado.',
        parameters: {
          type: 'object',
          properties: {
            amount: { type: 'number', description: 'Valor da conta em reais' },
            description: { type: 'string', description: 'Descrição da conta' },
            due_date: { type: 'string', description: 'Data de vencimento YYYY-MM-DD' },
            category: { type: 'string', description: 'Categoria (opcional)' },
            subcategory: { type: 'string', description: 'Subcategoria (opcional)' },
            recurrent: { type: 'boolean', description: 'Se é recorrente (mensal)' },
            frequency: { type: 'string', enum: ['monthly', 'weekly', 'yearly'], description: 'Frequência se recorrente' },
          },
          required: ['amount', 'description', 'due_date'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'mark_bill_paid',
        description: 'Marca uma conta pendente como paga. Use quando o usuário disser "paguei a conta de Y", "o boleto do Y já foi pago", "quitei Y". Busca por descrição/valor fuzzy.',
        parameters: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'Descrição/nome da conta (busca fuzzy)' },
            amount: { type: 'number', description: 'Valor da conta para ajudar a identificar (opcional)' },
            bill_id: { type: 'string', description: 'ID da conta se conhecido (opcional)' },
            payment_date: { type: 'string', description: 'Data do pagamento YYYY-MM-DD (default hoje)' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_upcoming_bills',
        description: 'Consulta contas a vencer nos próximos dias com detalhes e alertas de atraso. Use quando o usuário perguntar "o que vence essa semana?", "quais contas tenho pra pagar?", "tem algo vencido?", "próximos vencimentos".',
        parameters: {
          type: 'object',
          properties: {
            days: { type: 'number', description: 'Quantos dias à frente consultar (default 15, max 60)' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'export_summary',
        description: 'Gera um resumo financeiro mensal completo com receitas, despesas por categoria, top gastos e comparação com mês anterior. Use quando o usuário pedir "resumo do mês", "me manda o fechamento", "relatório mensal", "como foi meu mês?".',
        parameters: {
          type: 'object',
          properties: {
            month_offset: { type: 'number', description: '0 = mês atual, -1 = mês passado (default 0)' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_calendar_event',
        description: 'Cria evento no Google Calendar do usuário. Use quando pedir para agendar reunião, compromisso, consulta, lembrete com horário. Ex: "agenda reunião amanhã 14h", "marca dentista sexta 10h", "lembrete aniversário dia 20".',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Título do evento (ex: "Reunião com contador")' },
            start_date: { type: 'string', description: 'Data no formato YYYY-MM-DD' },
            start_time: { type: 'string', description: 'Hora no formato HH:MM (opcional, sem hora = dia inteiro)' },
            end_time: { type: 'string', description: 'Hora de término HH:MM (opcional, default +1h)' },
            description: { type: 'string', description: 'Descrição opcional do evento' },
            all_day: { type: 'boolean', description: 'true = evento de dia inteiro (default false)' },
          },
          required: ['title', 'start_date'],
          additionalProperties: false,
        },
      },
    },
    // ─── FASE 1 (P0): Tools de gestão de plano ──────────────────────────────────
    {
      type: 'function',
      function: {
        name: 'query_plan_options',
        description: 'Lista os planos disponíveis com preços, limites e recursos. Use quando o usuário perguntar "quais planos vocês têm?", "quanto custa o avançado?", "me mostra os planos PJ", "qual a diferença entre os planos?". SEMPRE use isso ao invés de chutar preços ou inventar info de plano.',
        parameters: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['pf', 'pj', 'all'], description: 'Filtra: pf = pessoa física, pj = empresarial, all = todos (default all)' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'request_plan_change',
        description: 'Inicia mudança de plano (upgrade ou downgrade). Gera link mágico pré-preenchido pro app finalizar pagamento. Use quando o usuário disser "quero fazer upgrade", "quero o avançado", "quero descer pro essencial", "muda meu plano pra X". NUNCA execute sem o nome do plano destino.',
        parameters: {
          type: 'object',
          properties: {
            target_plan: { type: 'string', enum: ['pf_essencial','pf_casal','pf_avancado','pf_ilimitado','pj_starter','pj_business','pj_enterprise'], description: 'Plano de destino' },
            reason: { type: 'string', description: 'Motivo opcional (ex: "preciso de mais créditos")' },
          },
          required: ['target_plan'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'request_cancellation',
        description: 'Solicita cancelamento da assinatura. SEMPRE chame primeiro com confirm=false (gera pedido de confirmação dupla). SÓ chame com confirm=true quando o usuário responder EXATAMENTE "SIM CANCELAR" na mensagem seguinte. Use quando o usuário disser "quero cancelar", "cancela minha assinatura", "não quero mais o serviço".',
        parameters: {
          type: 'object',
          properties: {
            confirm: { type: 'boolean', description: 'false na 1ª chamada (pede confirmação), true SÓ se usuário respondeu "SIM CANCELAR"' },
            reason: { type: 'string', description: 'Motivo do cancelamento (opcional, melhora suporte)' },
          },
          required: ['confirm'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'request_refund',
        description: 'Solicita reembolso dentro da garantia de 7 dias da primeira cobrança. SEMPRE chame primeiro com confirm=false. SÓ chame com confirm=true quando o usuário responder EXATAMENTE "SIM REEMBOLSAR". Use quando o usuário disser "quero meu dinheiro de volta", "pede reembolso", "estorna minha cobrança". A função valida a janela de 7 dias automaticamente.',
        parameters: {
          type: 'object',
          properties: {
            confirm: { type: 'boolean', description: 'false na 1ª chamada (pede confirmação), true SÓ se usuário respondeu "SIM REEMBOLSAR"' },
            reason: { type: 'string', description: 'Motivo do reembolso (opcional, melhora suporte)' },
          },
          required: ['confirm'],
          additionalProperties: false,
        },
      },
    },
  ]

  // Multi-turn loop: Gemini may call query_finances first, then process_message
  const MAX_TURNS = 5 // increased to support new tools that may chain (e.g. query then respond)
  let totalTokensUsed = 0 // Accumulate tokens across all turns for dynamic credit calculation
  let leakRetries = 0 // counts retries triggered by detected technical-text leaks
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    // Enterprise guard: kill-switch / circuit / budget (skip rate-limit; queue handles it)
    const __waGuard = await aiPreflight(supabase, {
      orgId: orgId ?? null,
      service: 'process-whatsapp',
      estTokens: 2000,
      consumeRateToken: false,
    })
    if (!__waGuard.ok) {
      console.warn(`⚠️ AI guard blocked process-whatsapp: ${__waGuard.reason}`)
      throw new Error(`AI_GUARD_${__waGuard.reason.toUpperCase()}`)
    }
    const __waCtx = __waGuard.ctx
    const __wat0 = Date.now()
    const response = await fetchWithRetry(AI_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: buildAiHeaders(apiKey),
      body: JSON.stringify(prepareAiChatBody({
        model,
        messages,
        tools,
        tool_choice: 'auto',
      })),
    })

    if (!response.ok) {
      const errText = await response.text()
      await aiRecordFailure(supabase, { ...__waCtx, model, status: response.status, ms: Date.now()-__wat0 })
      if (response.status === 429) throw new Error('RATE_LIMITED')
      throw new Error(`AI error ${response.status}: ${errText}`)
    }

    const data = await response.json()
    // Token usage logging for cost monitoring
    if (data.usage) {
      const turnTokens = data.usage.total_tokens || 0
      totalTokensUsed += turnTokens
      console.log(`📊 Tokens turn=${turn}: in=${data.usage.prompt_tokens || 0} out=${data.usage.completion_tokens || 0} total=${turnTokens} cumulative=${totalTokensUsed} model=${model}`)
      await aiRecordSuccess(supabase, {
        ...__waCtx, model,
        tokensIn: data.usage.prompt_tokens || 0,
        tokensOut: data.usage.completion_tokens || 0,
        ms: Date.now()-__wat0,
      })
    }
    const choice = data.choices?.[0]
    const assistantMsg = choice?.message

    if (!assistantMsg) throw new Error('AI did not return a message')

    // If AI returned a text response without tool calls
    const noToolCalls = !assistantMsg.tool_calls || (Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length === 0)
    if ((choice.finish_reason === 'stop' && noToolCalls) || noToolCalls) {
      const rawContent = typeof assistantMsg.content === 'string' ? assistantMsg.content : ''
      console.log(`🧠 AI returned direct text (turn ${turn}, len=${rawContent.length})`)

      // Detect tool-syntax leaks (e.g. "print(default_api.register_income(...))")
      if (rawContent && isLeakedTechnicalText(rawContent) && leakRetries < 1) {
        leakRetries++
        console.warn(`🚨 Detected leaked technical text in AI output. Retrying with reinforced instruction. Sample: ${rawContent.slice(0, 120)}`)
        // Push the offending output and a corrective system message; loop will retry
        messages.push({ role: 'assistant', content: rawContent })
        messages.push({
          role: 'system',
          content: 'A última resposta vazou sintaxe interna ("default_api", "print(", "register_income(...)" etc.). NUNCA escreva isso ao usuário. Para registrar, CHAME a tool process_message ou register_income (não escreva o nome dela como texto). Se for apenas conversar, responda em português natural, sem código.',
        })
        continue
      }

      const sanitized = sanitizeOutgoingText(rawContent)
      return {
        action: 'conversation',
        reply_message: sanitized || getRandomError('empty_response'),
        amount: 0,
        category: 'outros',
        type: 'expense',
        confidence_score: 0,
        tokens_used: totalTokensUsed,
      }
    }

    const toolCalls = assistantMsg.tool_calls || []

    // Check if process_message was called — that's the final answer
    const processCall = toolCalls.find((tc: any) => tc.function.name === 'process_message')
    if (processCall) {
      const result = JSON.parse(processCall.function.arguments)
      
      // Fallback escalonado: mídia + baixa confiança no piso (flash-lite) → sobe
      // pro Gemini 3 Flash Preview (multimodal, ~4x custo do lite mas dentro
      // do teto da regra "flash-lite piso"). Só dispara uma vez por turno.
      // PR-2 (2026-07-20): swap gemini-2.5-pro → gemini-3-flash-preview
      // (proibido pela regra AI Model Cost Floor + secondary já usa esse id).
      if (hasMedia && model === 'google/gemini-2.5-flash-lite' && typeof result.confidence_score === 'number' && result.confidence_score < 0.5) {
        console.log(`⚠️ Low confidence (${result.confidence_score}) with flash-lite on media, retrying with gemini-3-flash-preview...`)
        model = 'google/gemini-3-flash-preview'
        messages.length = messages.length > 0 ? messages.findIndex((m: any) => m.role === 'user' && Array.isArray(m.content)) + 1 : messages.length
        if (messages.length === 0) messages.push({ role: 'user', content: userContent.length === 1 && userContent[0].type === 'text' ? userContent[0].text : userContent })
        continue
      }
      
      // Guarantee reply_message is never empty inside the loop (before external fallback)
      if (!result.reply_message && result.action === 'register' && result.amount > 0) {
        console.log('⚠️ reply_message empty on register inside loop — generating standardized receipt')
        result.reply_message = buildReceipt({
          type: result.type === 'income' ? 'income' : 'expense',
          amount: result.amount,
          category: result.category ? displayCategory(result.category) : null,
          subcategory: result.subcategory || null,
          description: result.description || null,
          cardName: result.credit_card_name || null,
          billingMonth: result.billing_month || null,
          purchaseDate: result.purchase_date || result.date || null,
          dueDate: result.due_date || result.payment_date || null,
          isPaid: !!result.is_already_paid,
        })
      }
      if (!result.reply_message && result.action === 'register_multiple') {
        result.reply_message = `✅ *Lançamentos registrados.*` + conversationalActionsHint('batch')
      }
      console.log(`✅ Final result with ${model}, confidence: ${result.confidence_score}, tokens: ${totalTokensUsed}`)
      result.tokens_used = totalTokensUsed
      return result
    }

    // Handle undo_last_entry calls
    const undoCall = toolCalls.find((tc: any) => tc.function.name === 'undo_last_entry')
    if (undoCall && orgId) {
      const undoParams = JSON.parse(undoCall.function.arguments || '{}')
      console.log(`🔄 AI requested undo_last_entry: reason=${undoParams.reason || 'user correction'}`)

      const undoResult = await executeUndoLastEntry(supabase, phone, orgId)
      console.log(`🔄 Undo result: ${JSON.stringify(undoResult)}`)

      // Clear last_entry from interactor state — it's been cancelled
      if (undoResult?.success && phone) {
        try {
          await supabase.from('whatsapp_conversation_state')
            .update({ last_entry_id: null, last_entry_table: null, menu_state: null, menu_payload: {} })
            .eq('phone', phone)
        } catch (e) { console.warn('⚠️ state clear (undo) failed:', e instanceof Error ? e.message : e) }
      }

      // Add assistant message with tool call + tool response
      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: undoCall.id,
        content: JSON.stringify(undoResult),
      })

      // Continue loop — Gemini will now format the response or register the correct entry
      continue
    }

    // Handle correct_last_type calls
    const correctTypeCall = toolCalls.find((tc: any) => tc.function.name === 'correct_last_type')
    if (correctTypeCall && orgId && userId) {
      const ctParams = JSON.parse(correctTypeCall.function.arguments || '{}')
      const newType = (ctParams.new_type === 'income' || ctParams.new_type === 'expense') ? ctParams.new_type : 'income'
      console.log(`🔁 AI requested correct_last_type → ${newType}`)

      const ctResult = await executeCorrectLastType(supabase, phone, orgId, userId, newType)
      console.log(`🔁 correct_last_type result: ${JSON.stringify({ success: ctResult.success })}`)

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: correctTypeCall.id,
        content: JSON.stringify(ctResult),
      })

      continue
    }

    // Handle cancel_specific calls
    const cancelSpecificCall = toolCalls.find((tc: any) => tc.function.name === 'cancel_specific')
    if (cancelSpecificCall && orgId) {
      const csParams = JSON.parse(cancelSpecificCall.function.arguments || '{}')
      console.log(`🔄 AI requested cancel_specific: indices=${JSON.stringify(csParams.indices)}`)

      const csResult = await executeCancelSpecific(supabase, phone, orgId, csParams.indices || [])
      console.log(`🔄 cancel_specific result: ${JSON.stringify(csResult)}`)

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: cancelSpecificCall.id,
        content: JSON.stringify(csResult),
      })

      continue
    }

    const editCall = toolCalls.find((tc: any) => tc.function.name === 'edit_last_entry')
    if (editCall && orgId) {
      const editParams = JSON.parse(editCall.function.arguments || '{}')
      console.log(`✏️ AI requested edit_last_entry: ${JSON.stringify(editParams)}`)

      const editResult = await executeEditLastEntry(supabase, phone, orgId, editParams, preloadedCustomCats, preloadedCustomSubs)
      console.log(`✏️ Edit result: ${JSON.stringify(editResult)}`)

      // Re-record edited entry as the last interactable item
      if (editResult?.success && editResult.edited_id && phone) {
        try {
          const tbl = (editResult.table === 'contas_receber' ? 'contas_receber' : 'contas_pagar') as 'contas_pagar' | 'contas_receber'
          await recordLastEntry(supabase, phone, orgId, {
            id: editResult.edited_id,
            table: tbl,
            snapshot: { descricao: editResult.description || editParams.new_description, valor: editResult.amount || editParams.new_amount, user_id: userId, created_at: new Date().toISOString() },
          })
        } catch (e) { console.warn('⚠️ recordLastEntry (edit) failed:', e instanceof Error ? e.message : e) }
      }

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: editCall.id,
        content: JSON.stringify(editResult),
      })

      continue
    }

    // Handle query_finances calls — execute and feed back
    const queryCall = toolCalls.find((tc: any) => tc.function.name === 'query_finances')
    if (queryCall && orgId) {
      const queryParams = JSON.parse(queryCall.function.arguments)
      console.log(`📊 AI requested query_finances: ${JSON.stringify(queryParams)}`)

      const queryResult = await executeFinanceQuery(supabase, orgId, queryParams)
      console.log(`📊 Query result: ${JSON.stringify(queryResult).substring(0, 200)}`)

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: queryCall.id,
        content: JSON.stringify(queryResult),
      })

      continue
    }

    // Handle query_budget_status calls
    const budgetCall = toolCalls.find((tc: any) => tc.function.name === 'query_budget_status')
    if (budgetCall && orgId) {
      console.log(`📊 AI requested query_budget_status`)
      const budgetResult = await executeBudgetStatusQuery(supabase, orgId)
      console.log(`📊 Budget status result: ${JSON.stringify(budgetResult).substring(0, 300)}`)

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: budgetCall.id,
        content: JSON.stringify(budgetResult),
      })

      continue
    }

    // Handle contribute_goal calls
    const goalCall = toolCalls.find((tc: any) => tc.function.name === 'contribute_goal')
    if (goalCall && orgId && userId) {
      const goalParams = JSON.parse(goalCall.function.arguments)
      console.log(`🎯 AI requested contribute_goal: ${JSON.stringify(goalParams)}`)
      const goalResult = await executeContributeGoal(supabase, orgId, userId, goalParams)
      console.log(`🎯 Goal contribution result: ${JSON.stringify(goalResult)}`)

      // Clear menu state — last_entry no longer applies after goal contribution
      if (goalResult?.success && phone) {
        try {
          await supabase.from('whatsapp_conversation_state').upsert({
            phone, organization_id: orgId,
            last_entry_id: null, last_entry_table: null,
            last_entry_snapshot: { kind: 'goal', goal_title: goalResult.goal_title, amount: goalParams.amount },
            menu_state: null, menu_payload: {},
            expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          }, { onConflict: 'phone' })
        } catch (e) { console.warn('⚠️ state update (goal) failed:', e instanceof Error ? e.message : e) }
      }

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: goalCall.id,
        content: JSON.stringify(goalResult),
      })

      continue
    }

    // Handle compare_months calls
    const compareCall = toolCalls.find((tc: any) => tc.function.name === 'compare_months')
    if (compareCall && orgId) {
      const compareParams = JSON.parse(compareCall.function.arguments || '{}')
      console.log(`📊 AI requested compare_months: offset=${compareParams.month_offset ?? -1}`)
      const compareResult = await executeCompareMonths(supabase, orgId, compareParams.month_offset ?? -1)
      console.log(`📊 Compare months result: ${JSON.stringify(compareResult).substring(0, 300)}`)

      messages.push(assistantMsg)
      messages.push({
        role: 'tool',
        tool_call_id: compareCall.id,
        content: JSON.stringify(compareResult),
      })

      continue
    }

    // Handle register_multiple calls — return directly like process_message
    const multiCall = toolCalls.find((tc: any) => tc.function.name === 'register_multiple')
    if (multiCall) {
      const result = JSON.parse(multiCall.function.arguments)
      console.log(`📦 register_multiple: ${result.transactions?.length || 0} transactions`)
      return {
        action: 'register_multiple',
        reply_message: result.reply_message,
        transactions: result.transactions || [],
        credit_card_name: result.credit_card_name || null,
        media_transcription: result.media_transcription || null,
        amount: 0,
        category: 'outros',
        type: 'expense',
        confidence_score: 0.9,
        tokens_used: totalTokensUsed,
      }
    }

    // Handle register_income calls
    const incomeCall = toolCalls.find((tc: any) => tc.function.name === 'register_income')
    if (incomeCall && orgId && userId) {
      const incomeParams = JSON.parse(incomeCall.function.arguments)
      console.log(`💰 AI requested register_income: ${JSON.stringify(incomeParams)}`)
      const incomeResult = await executeRegisterIncome(supabase, orgId, userId, incomeParams)
      console.log(`💰 Register income result: ${JSON.stringify(incomeResult)}`)

      if (incomeResult?.success && incomeResult.id && phone) {
        try {
          await recordLastEntry(supabase, phone, orgId, {
            id: incomeResult.id,
            table: 'contas_receber',
            snapshot: { descricao: incomeParams.description, valor: incomeParams.amount, categoria: incomeParams.category, subcategoria: incomeParams.subcategory, user_id: userId, created_at: new Date().toISOString() },
          })
        } catch (e) { console.warn('⚠️ recordLastEntry (income) failed:', e instanceof Error ? e.message : e) }
      }

      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: incomeCall.id, content: JSON.stringify(incomeResult) })
      continue
    }

    // Handle query_investments calls
    const investCall = toolCalls.find((tc: any) => tc.function.name === 'query_investments')
    if (investCall && orgId) {
      console.log(`📈 AI requested query_investments`)
      const investResult = await executeQueryInvestments(supabase, orgId)
      console.log(`📈 Investments result: ${JSON.stringify(investResult).substring(0, 300)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: investCall.id, content: JSON.stringify(investResult) })
      continue
    }

    // Handle create_budget calls
    const createBudgetCall = toolCalls.find((tc: any) => tc.function.name === 'create_budget')
    if (createBudgetCall && orgId && userId) {
      const budgetParams = JSON.parse(createBudgetCall.function.arguments)
      console.log(`📊 AI requested create_budget: ${JSON.stringify(budgetParams)}`)
      const budgetResult = await executeCreateBudget(supabase, orgId, userId, budgetParams)
      console.log(`📊 Create budget result: ${JSON.stringify(budgetResult)}`)

      // Clear last_entry — budget is not directly editable via numeric menu
      if (budgetResult?.success && phone) {
        try {
          await supabase.from('whatsapp_conversation_state').upsert({
            phone, organization_id: orgId,
            last_entry_id: null, last_entry_table: null,
            last_entry_snapshot: { kind: 'budget', category: budgetParams.category, monthly_limit: budgetParams.monthly_limit },
            menu_state: null, menu_payload: {},
            expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          }, { onConflict: 'phone' })
        } catch (e) { console.warn('⚠️ state update (budget) failed:', e instanceof Error ? e.message : e) }
      }

      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: createBudgetCall.id, content: JSON.stringify(budgetResult) })
      continue
    }

    // Handle create_goal calls
    const createGoalCall = toolCalls.find((tc: any) => tc.function.name === 'create_goal')
    if (createGoalCall && orgId && userId) {
      const goalParams = JSON.parse(createGoalCall.function.arguments)
      console.log(`🎯 AI requested create_goal: ${JSON.stringify(goalParams)}`)
      const goalResult = await executeCreateGoal(supabase, orgId, userId, goalParams)
      console.log(`🎯 Create goal result: ${JSON.stringify(goalResult)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: createGoalCall.id, content: JSON.stringify(goalResult) })
      continue
    }

    // Handle schedule_bill calls
    const scheduleBillCall = toolCalls.find((tc: any) => tc.function.name === 'schedule_bill')
    if (scheduleBillCall && orgId && userId) {
      const scheduleParams = JSON.parse(scheduleBillCall.function.arguments)
      console.log(`📅 AI requested schedule_bill: ${JSON.stringify(scheduleParams)}`)
      const scheduleResult = await executeScheduleBill(supabase, orgId, userId, scheduleParams)
      console.log(`📅 Schedule bill result: ${JSON.stringify(scheduleResult)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: scheduleBillCall.id, content: JSON.stringify(scheduleResult) })
      continue
    }

    // Handle mark_bill_paid calls
    const markPaidCall = toolCalls.find((tc: any) => tc.function.name === 'mark_bill_paid')
    if (markPaidCall && orgId) {
      const paidParams = JSON.parse(markPaidCall.function.arguments)
      console.log(`✅ AI requested mark_bill_paid: ${JSON.stringify(paidParams)}`)
      const paidResult = await executeMarkBillPaid(supabase, orgId, paidParams)
      console.log(`✅ Mark paid result: ${JSON.stringify(paidResult)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: markPaidCall.id, content: JSON.stringify(paidResult) })
      continue
    }

    // Handle query_upcoming_bills calls
    const upcomingCall = toolCalls.find((tc: any) => tc.function.name === 'query_upcoming_bills')
    if (upcomingCall && orgId) {
      const upcomingParams = JSON.parse(upcomingCall.function.arguments || '{}')
      console.log(`📋 AI requested query_upcoming_bills: days=${upcomingParams.days || 15}`)
      const upcomingResult = await executeQueryUpcomingBills(supabase, orgId, upcomingParams)
      console.log(`📋 Upcoming bills result: ${JSON.stringify(upcomingResult).substring(0, 300)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: upcomingCall.id, content: JSON.stringify(upcomingResult) })
      continue
    }

    // Handle export_summary calls
    const exportCall = toolCalls.find((tc: any) => tc.function.name === 'export_summary')
    if (exportCall && orgId) {
      const exportParams = JSON.parse(exportCall.function.arguments || '{}')
      console.log(`📄 AI requested export_summary: offset=${exportParams.month_offset || 0}`)
      const exportResult = await executeExportSummary(supabase, orgId, exportParams)
      console.log(`📄 Export summary result: ${JSON.stringify(exportResult).substring(0, 300)}`)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: exportCall.id, content: JSON.stringify(exportResult) })
      continue
    }

    // Handle create_calendar_event calls
    const calendarCall = toolCalls.find((tc: any) => tc.function.name === 'create_calendar_event')
    if (calendarCall && orgId && userId) {
      const calendarParams = JSON.parse(calendarCall.function.arguments || '{}')
      console.log(`📅 AI requested create_calendar_event: ${calendarParams.title} on ${calendarParams.start_date}`)
      const calendarResult = await executeCreateCalendarEvent(supabase, orgId, userId, calendarParams)
      console.log(`📅 Calendar event result: ${JSON.stringify(calendarResult).substring(0, 300)}`)

      // Clear last_entry — calendar event is not directly editable via numeric menu
      if (calendarResult?.success && phone) {
        try {
          await supabase.from('whatsapp_conversation_state').upsert({
            phone, organization_id: orgId,
            last_entry_id: null, last_entry_table: null,
            last_entry_snapshot: { kind: 'calendar', title: calendarParams.title, start_date: calendarParams.start_date },
            menu_state: null, menu_payload: {},
            expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          }, { onConflict: 'phone' })
        } catch (e) { console.warn('⚠️ state update (calendar) failed:', e instanceof Error ? e.message : e) }
      }

      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: calendarCall.id, content: JSON.stringify(calendarResult) })
      continue
    }

    // ─── FASE 1 (P0): dispatchers de plano ────────────────────────────────────
    const planOptionsCall = toolCalls.find((tc: any) => tc.function.name === 'query_plan_options')
    if (planOptionsCall && orgId) {
      const p = JSON.parse(planOptionsCall.function.arguments || '{}')
      console.log(`💼 AI requested query_plan_options: type=${p.type || 'all'}`)
      const r = await executeQueryPlanOptions(supabase, orgId, p)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: planOptionsCall.id, content: JSON.stringify(r) })
      continue
    }

    const planChangeCall = toolCalls.find((tc: any) => tc.function.name === 'request_plan_change')
    if (planChangeCall && orgId) {
      const p = JSON.parse(planChangeCall.function.arguments || '{}')
      console.log(`💼 AI requested request_plan_change: target=${p.target_plan}`)
      const r = await executeRequestPlanChange(supabase, orgId, p)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: planChangeCall.id, content: JSON.stringify(r) })
      continue
    }

    const cancelCall = toolCalls.find((tc: any) => tc.function.name === 'request_cancellation')
    if (cancelCall && orgId && userId && phone) {
      const p = JSON.parse(cancelCall.function.arguments || '{}')
      console.log(`💼 AI requested request_cancellation: confirm=${p.confirm}`)
      const r = await executeRequestCancellation(supabase, orgId, userId, phone, p)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: cancelCall.id, content: JSON.stringify(r) })
      continue
    }

    const refundCall = toolCalls.find((tc: any) => tc.function.name === 'request_refund')
    if (refundCall && orgId && userId && phone) {
      const p = JSON.parse(refundCall.function.arguments || '{}')
      console.log(`💼 AI requested request_refund: confirm=${p.confirm}`)
      const r = await executeRequestRefund(supabase, orgId, userId, phone, p)
      messages.push(assistantMsg)
      messages.push({ role: 'tool', tool_call_id: refundCall.id, content: JSON.stringify(r) })
      continue
    }


    console.warn(`⚠️ Unknown tool call: ${toolCalls.map((tc: any) => tc.function.name).join(', ')}`)
    // PR-C — Last-resort batch routing guard.
    // Antes de devolver "Não captei totalmente" (UX horrível pra usuário que
    // mandou 9 lançamentos), tenta detectar batch multi-linha. Se matchear,
    // renderiza preview + Magic Link em vez do template seco.
    const _freeChatBatchA = await tryBatchFallbackReply(currentMessage.text || '')
    return {
      action: 'conversation',
      reply_message: _freeChatBatchA || (getRandomError('empty_response') + '\n\nManda o valor + do que foi, ou pergunta uma coisa de cada vez.'),
      amount: 0,
      category: 'outros',
      type: 'expense',
      confidence_score: 0,
      tokens_used: totalTokensUsed,
    }
  }

  // Max turns exceeded
  console.warn('⚠️ Max tool-calling turns exceeded')
  const _freeChatBatchB = await tryBatchFallbackReply(currentMessage.text || '')
  return {
    action: 'conversation',
    reply_message: _freeChatBatchB || (getRandomError('empty_response') + '\n\nManda o valor + do que foi, ou pergunta uma coisa de cada vez.'),
    amount: 0,
    category: 'outros',
    type: 'expense',
    confidence_score: 0,
    tokens_used: totalTokensUsed,
  }
}

/**
 * PR-C — helper inline pra free-chat: detecta batch multi-linha e devolve
 * preview amigável em vez do "Não captei totalmente". Retorna `null` quando
 * não casa (caller mantém o template legacy).
 */
async function tryBatchFallbackReply(text: string): Promise<string | null> {
  if (!text || text.trim().length < 20) return null
  try {
    const { detectStrongBatchPattern } = await import('../_shared/whatsapp/batchPatternDetector.ts')
    const { renderBatchPreview } = await import('../_shared/whatsapp/batchPreviewRender.ts')
    const det = detectStrongBatchPattern({ text })
    if (det.matched && det.strength === 'strong' && det.items) {
      console.warn('[freechat_batch_routing_guard]', JSON.stringify({
        amount_lines: det.amount_lines, total_lines: det.total_lines,
        recovered_via: 'freechat_last_resort',
      }))
      return renderBatchPreview({ items: det.items, kind: 'expense' })
    }
  } catch (e) {
    console.warn('[freechat_batch_routing_guard_failed]', (e as Error).message)
  }
  return null
}

// ─── Main handler ──────────────────────────────────────────────────────────────

// Validação do CAPABILITY_MAP no boot do worker.
// Loga drift entre mapa e enums dos contratos. Não bloqueia o boot.
import { logCapabilityMapValidation } from '../_shared/whatsapp/capabilityMapValidator.ts'
import { capabilityMapBlockSize } from '../_shared/whatsapp/capabilityMapRenderer.ts'
import { parseMediaDataUri } from '../_shared/whatsapp/mediaDataUri.ts'
try {
  const _report = logCapabilityMapValidation()
  const _size = capabilityMapBlockSize()
  console.log(JSON.stringify({ event: 'capability_map_block_size', ...(_size) }))
} catch (e) {
  console.warn(JSON.stringify({ event: 'capability_map_boot_error', error: e instanceof Error ? e.message : String(e) }))
}

async function handleAdminReplay(req: Request): Promise<Response> {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const authHeader = req.headers.get('Authorization')
  if (!supabaseUrl || !serviceKey || !anonKey) return json({ error: 'backend_not_configured' }, 500)
  if (!authHeader) return json({ error: 'unauthorized' }, 401)

  const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } })
  const { data: userData, error: userError } = await userClient.auth.getUser()
  if (userError || !userData?.user) return json({ error: 'unauthorized' }, 401)
  const admin = createClient(supabaseUrl, serviceKey)
  const { data: isAdmin } = await admin.rpc('has_role', { _user_id: userData.user.id, _role: 'sys_admin' })
  if (!isAdmin) return json({ error: 'forbidden' }, 403)

  let body: Record<string, unknown>
  try { body = await req.json() } catch { return json({ error: 'invalid_json' }, 400) }
  const organizationId = String(body.organization_id ?? '').trim()
  const userId = String(body.user_id ?? '').trim()
  const phone = String(body.phone ?? '').replace(/\D/g, '')
  const rawMessage = String(body.raw_message ?? '').trim()
  const messageType = body.message_type === 'audio' || body.message_type === 'image' ? body.message_type : 'text'
  const mediaDataUri = typeof body.media_data_uri === 'string' ? body.media_data_uri : null
  if (!organizationId || !userId || !phone || !rawMessage) return json({ error: 'missing_required_fields' }, 400)
  if (messageType !== 'text' && !mediaDataUri) return json({ error: 'media_data_uri_required' }, 400)

  // Permissão é VÍNCULO, nunca a org ativa do painel (`profiles.organization_id`).
  // Com multi-espaço, o mesmo perfil escreve no pessoal e na empresa — checar o
  // perfil aqui reproduziria exatamente o bug que derrubou o commit atômico.
  const { data: membership } = await admin.from('organization_memberships')
    .select('user_id, organization_id').eq('user_id', userId).eq('organization_id', organizationId).maybeSingle()
  if (!membership) return json({ error: 'identity_not_in_organization' }, 400)
  const { data: profile } = await admin.from('profiles').select('user_id, full_name').eq('user_id', userId).maybeSingle()
  if (!profile) return json({ error: 'identity_not_found' }, 400)


  const started = Date.now()
  const traceId = crypto.randomUUID()

  // Modo gravação real: percorre EXATAMENTE o pipeline de produção
  // (envelope → uma IA → commit atômico), inclusive persistindo lançamentos.
  if (body.commit === true) {
    const out = await runUnifiedPipeline({
      supabase: admin,
      phone,
      message_type: messageType,
      raw_message: rawMessage,
      message_text: rawMessage,
      media_data_uri: mediaDataUri ?? undefined,
      organization_id: organizationId,
      user_id: userId,
      user_name: profile.full_name ?? null,
      raw_payload: { admin_replay_commit: true },
      trace_id: traceId,
      cost_mode: 'unified',
      whatsapp_limit: 0,
    })
    return json({
      ok: out.short_circuit_stage === 'atomic_commit_success',
      trace_id: out.trace_id,
      committed: out.short_circuit_stage === 'atomic_commit_success',
      stage: out.short_circuit_stage,
      latency_ms: Date.now() - started,
      reply: out.reply_text,
      separate_notices: out.separate_notices ?? [],
      metadata: out.metadata,
    })
  }

  const envelope = await buildReplayContextEnvelope({ supabase: admin, phone, organization_id: organizationId })
  if (envelope.degraded || Object.keys(envelope.categories).length === 0) {
    return json({ ok: false, trace_id: traceId, error: 'context_degraded', committed: false })
  }
  const resolved = await resolveReplayTurn({
    envelope, rawMessage, messageType, mediaDataUri,
    userName: profile.full_name ?? null, supabase: admin, phone, trace_id: traceId,
  })
  const safety = replayPlanIsSafe(resolved.plan, { truncated: resolved.truncated })
  const result = {
    ok: resolved.ok && !!resolved.plan && safety.safe,
    trace_id: traceId,
    committed: false,
    error: resolved.error ?? (safety.safe ? null : safety.reason),
    latency_ms: Date.now() - started,
    model: resolved.model,
    max_tokens: resolved.max_tokens ?? null,
    tokens_in: resolved.tokens_in ?? null,
    tokens_out: resolved.tokens_out ?? null,
    response_source: resolved.response_source ?? null,
    validation_errors: resolved.validation_errors ?? [],
    item_count: resolved.plan?.operations.length ?? 0,
    plan: resolved.plan,
  }
  const { error: auditError } = await admin.from('whatsapp_turn_artifacts').insert({
    turn_id: `${traceId}:admin-replay`, trace_id: traceId, organization_id: organizationId,
    user_id: userId, phone, source: messageType, raw_text: rawMessage,
    extracted: { diagnostic_replay: true, requested_by: userData.user.id, result },
    unfilled_fields: [], entry_refs: [], model: resolved.model,
    tokens_in: resolved.tokens_in ?? null, tokens_out: resolved.tokens_out ?? null,
  })
  if (auditError) {
    console.error('[admin_whatsapp_replay_audit_failed]', auditError.message)
    return json({ error: 'audit_persist_failed', committed: false }, 500)
  }
  return json(result)
}

Deno.serve(async (req) => {
  // Bancada de provas — rota lateral, OBSERVAÇÃO PURA (não comita, não envia).
  // Fica dentro desta função porque o pipeline e a service role key vivem aqui.
  if (new URL(req.url).searchParams.get('bench') === '1') {
    // A verificação do navegador vem sem login: responde antes do portão de
    // administrador, que continua valendo para o pedido de verdade.
    if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
    return await handleBench(req, corsHeaders)
  }

  // Onda 2 — turn markers: emite 4 marcos por turno pra reconstruir latência
  // direto do edge-function-logs sem depender do banco. Útil quando o trace
  // não persiste (FK/RLS) ou quando os spans não cobrem alguma seção.
  const __turnT0 = Date.now()
  const __turnMark = (marker: string, extra?: Record<string, unknown>) => {
    try {
      console.log('[turn_marker]', JSON.stringify({
        marker,
        t_ms: Date.now() - __turnT0,
        ...(extra || {}),
      }))
    } catch { /* noop */ }
  }

  // Onda Zero — detecta cold boot 1x por isolate; primeiro turno após boot
  // < 800ms é "cold". Vai pra ai_cost_turns.cold_boot via mark() acc.
  // Também limpa o __currentTraceId herdado do isolate anterior.
  let __coldBoot = false
  try {
    const { detectColdBoot } = await import('../_shared/observability/mark.ts')
    __coldBoot = detectColdBoot()
  } catch { /* noop */ }
  ;(globalThis as any).__currentTraceId = null
  __turnMark('entry', { cold_boot: __coldBoot })
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  const requestUrl = new URL(req.url)
  if (requestUrl.searchParams.get('admin_replay') === '1') {
    if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
    return handleAdminReplay(req)
  }

  // Warm-ping short-circuit — cron horário mantém a função morna, cortando
  // ~2s de cold boot dos primeiros turnos após período de silêncio.
  // Contrato canônico: GET/POST /?warm=1 → 200 imediato, sem tocar em nada.
  //
  // Cinto e suspensório: aceita também `{"warm":true,"source":"cron"}` no CORPO.
  // Motivo (incidente 28/07/2026): o cron chamava `cron_invoke('process-whatsapp',
  // '{"warm":true}')` — sem query string. O atalho não pegava, a execução caía no
  // guard de `x-api-key` (cron_invoke só manda Authorization) e gerava um 401
  // 'Missing x-api-key' em `webhooks_log` a cada 10 minutos, 144x/dia, sem
  // aquecer nada. O cron foi corrigido; esta rede evita que a regressão volte.
  try {
    const __url = new URL(req.url)
    let __isWarm = __url.searchParams.get('warm') === '1'

    if (!__isWarm && req.method === 'POST' && !req.headers.get('x-api-key')) {
      try {
        const __peek = await req.clone().json()
        __isWarm = __peek?.warm === true && __peek?.source === 'cron'
      } catch { /* corpo não-JSON: não é warm ping */ }
    }

    if (__isWarm) {
      console.log('[warm_ping]', JSON.stringify({ cold_boot: __coldBoot, t_ms: Date.now() - __turnT0 }))
      return new Response(JSON.stringify({ ok: true, warm: true, cold_boot: __coldBoot }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  } catch { /* noop */ }




  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  // Onda Zero — habilita late-update de webhook_ack_ms / latency_evolution_send_ms /
  // evolution_http_status quando esses marks chegam APÓS o flushTurn já ter
  // consolidado a linha em `ai_cost_turns`.
  try {
    const { setMarkSupabaseClient } = await import('../_shared/observability/mark.ts')
    setMarkSupabaseClient(supabase)
  } catch { /* observability nunca quebra */ }
  const apiKey = req.headers.get('x-api-key')
  const ip = req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown'

  let body: any
  try {
    body = await req.json()
  } catch {
    await supabase.from('webhooks_log').insert({ status_code: 400, error_message: 'Invalid JSON', ip_address: ip, payload: null })
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!apiKey) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Missing x-api-key', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Missing x-api-key header' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Queue bypass: when called by queue-worker, validate via x-queue-key-id instead of hash
  const isQueueBypass = apiKey === '__queue_bypass__' && req.headers.get('x-queue-mode') === 'true'
  const queueKeyId = req.headers.get('x-queue-key-id')

  // Security: the bypass is an INTERNAL path (queue-worker / auto-confirm), which always
  // sends Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>. Without this check anyone who
  // learns an org's api_keys.id (a plain UUID) could impersonate the queue.
  const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const bearer = extractBearer(req)
  const serviceRoleOk = safeEqual(bearer, SERVICE_ROLE_KEY)

  if (isQueueBypass && !serviceRoleOk) {
    console.warn('[queue_bypass_would_reject]', JSON.stringify({ ip, has_bearer: bearer.length > 0, strict: true }))
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Queue bypass without service role', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Unauthorized queue bypass' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let keyData: any = null

  if (isQueueBypass && queueKeyId) {
    const { data: qKeyData, error: qKeyError } = await supabase
      .from('api_keys')
      .select('id, user_id, organization_id, is_active')
      .eq('id', queueKeyId)
      .maybeSingle()

    if (qKeyError || !qKeyData || !qKeyData.is_active) {
      await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Invalid queue key', ip_address: ip, payload: body })
      return new Response(JSON.stringify({ error: 'Invalid queue key' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    keyData = qKeyData
  } else if (isQueueBypass) {

    return new Response(JSON.stringify({ error: 'Missing queue key id' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } else {
    const keyHash = await sha256(apiKey)
    const { data: hashKeyData, error: keyError } = await supabase
      .from('api_keys')
      .select('id, user_id, organization_id, is_active')
      .eq('key_hash', keyHash)
      .maybeSingle()

    if (keyError || !hashKeyData || !hashKeyData.is_active) {
      await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Invalid or inactive API key', ip_address: ip, payload: body })
      return new Response(JSON.stringify({ error: 'Invalid or inactive API key' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    keyData = hashKeyData
  }

  // Chave de API só vale se o dono tiver papel sys_admin (mesma regra de process-media/receive-transaction).
  const { data: keyOwnerIsAdmin, error: roleErr } = await supabase.rpc('has_role', {
    _user_id: keyData.user_id,
    _role: 'sys_admin',
  })
  if (roleErr || keyOwnerIsAdmin !== true) {
    await supabase.from('webhooks_log').insert({
      status_code: 403,
      error_message: 'API key owner is not sys_admin',
      ip_address: ip,
      payload: body,
    })
    return new Response(JSON.stringify({ error: 'Forbidden API key' }), {
      status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const GEMINI_API_KEY = getAiApiKey()
  if (!GEMINI_API_KEY) {
    return new Response(JSON.stringify({ error: 'AI not configured' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // ─── A. Event filter ─────────────────────────────────────────────────────────
  // `messages.update` é o evento por onde a EDIÇÃO nativa do WhatsApp chega
  // (a Evolution remapeia o keyId para a mensagem original e anexa o novo
  // corpo). Filtrá-lo era o motivo de "TB → TV" nunca virar turno.
  const webhookEvent = body.event || body.data?.event || ''
  const ACCEPTED_EVENTS = [
    'messages.upsert', 'MESSAGES_UPSERT', 'messages.create', '',
    'messages.update', 'MESSAGES_UPDATE',
    'messages.edited', 'MESSAGES_EDITED',
  ]
  // Empty string = legacy payloads that don't send event field
  if (webhookEvent && !ACCEPTED_EVENTS.includes(webhookEvent)) {
    // Eventos de conexão/ligação da Evolution são encaminhados direto ao
    // `whatsapp-connection-hook` na rede interna (zero latência extra em
    // mensagens de usuário, zero salto por n8n e header `x-connection-secret`).
    const CONNECTION_HOOK_EVENTS = new Set([
      'CONNECTION_UPDATE', 'QRCODE_UPDATED', 'LOGOUT_INSTANCE', 'REMOVE_INSTANCE', 'CALL',
    ])
    const normEvent = String(webhookEvent).toUpperCase().replace(/\./g, '_')
    if (CONNECTION_HOOK_EVENTS.has(normEvent)) {
      const connSecret = Deno.env.get('WHATSAPP_CONNECTION_SECRET') || ''
      const supabaseInternal = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '')
      let forwarded = false
      if (supabaseInternal && connSecret) {
        try {
          const fwdRes = await fetch(`${supabaseInternal}/functions/v1/whatsapp-connection-hook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-connection-secret': connSecret,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(4000),
          })
          forwarded = fwdRes.ok
          if (!fwdRes.ok) {
            console.warn('[wa_conn_forward_failed]', { event: webhookEvent, status: fwdRes.status })
          }
        } catch (fwdErr) {
          console.warn('[wa_conn_forward_error]', { event: webhookEvent, message: (fwdErr as Error)?.message ?? String(fwdErr) })
        }
      } else {
        console.warn('[wa_conn_forward_skipped]', { event: webhookEvent, has_url: Boolean(supabaseInternal), has_secret: Boolean(connSecret) })
      }
      return new Response(JSON.stringify({ success: true, action: 'forwarded_connection_hook', event: webhookEvent, forwarded }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    console.log(`🚫 Ignoring webhook event type: "${webhookEvent}"`)
    return new Response(JSON.stringify({ success: true, action: 'event_filtered', event: webhookEvent }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Update que é só mudança de status (DELIVERY_ACK/READ, sem corpo de
  // mensagem) sai aqui: zero leitura, zero IA, zero custo.
  const isUpdateEvent = /^messages[._]?update$/i.test(String(webhookEvent).replace('.', '.'))
    || String(webhookEvent).toUpperCase() === 'MESSAGES_UPDATE'
  if (isUpdateEvent) {
    const upd = body.data ?? body
    const updMsg = upd?.message ?? upd?.data?.message ?? null
    const hasBody = !!updMsg
    // PROVA do formato: sem isto seguimos discutindo hipótese sobre o que a
    // Evolution entrega quando o usuário edita. Log de SHAPE, nunca de
    // conteúdo — só as chaves e a presença do envelope cifrado.
    console.info('[msg_update_payload_probe]', JSON.stringify({
      event: webhookEvent,
      key_id: upd?.keyId ?? upd?.key?.id ?? null,
      status: upd?.status ?? null,
      has_message: hasBody,
      message_keys: updMsg && typeof updMsg === 'object' ? Object.keys(updMsg).slice(0, 12) : [],
      has_secret_encrypted: !!updMsg?.secretEncryptedMessage,
      has_edited_message: !!updMsg?.editedMessage,
      has_conversation: typeof updMsg?.conversation === 'string',
      has_extended_text: typeof updMsg?.extendedTextMessage?.text === 'string',
      // Host da Evolution: quando a instância for atualizada para uma release
      // que decifra a edição, o shape acima muda sozinho e o parser que já
      // existe passa a funcionar — sem novo deploy nosso.
      evolution_host: (() => {
        try { return new URL(String(body.server_url ?? '')).host } catch { return null }
      })(),

    }))
    if (!hasBody) {
      console.info('[messages_update_status_only]', JSON.stringify({
        status: upd?.status ?? null, key_id: upd?.keyId ?? upd?.key?.id ?? null,
      }))
      return new Response(JSON.stringify({ success: true, action: 'status_update_ignored' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  }



  const isQueueJob = req.headers.get('x-queue-mode') === 'true'

  let typing: { stop: () => void } | null = null
  let interimTimer: { cancel: () => void; wasFired: () => boolean } | null = null
  // Turn-lock idempotente: impede que o mesmo job seja processado em paralelo
  // (causa raiz da duplicidade quando o worker dá timeout em 60s mas o pipeline
  // continua vivo e é re-invocado). Adquirido em modo fila logo após termos
  // messageId; liberado no finally do handler.
  let turnLockKey: string | null = null
  let turnLockHolder: string | null = null
  try {
    // 1. Extract message info
    const msgInfo = extractMessageInfo(body)
    console.log(`📩 [event=${webhookEvent || 'none'}] ${msgInfo.type} from ${msgInfo.phone} (${msgInfo.senderName}) [instance: ${msgInfo.instance || 'unknown'}] fromMe=${msgInfo.fromMe} isGroup=${msgInfo.isGroup}`)

    if (!msgInfo.phone) throw new Error('Could not extract phone number from payload')

    // I.60 — `@lid` nunca é telefone. Resolve pelo payload ou pelo mapa durável;
    // sem resolução, GUARDA a mensagem e sai sem responder (nunca vira lead,
    // nunca "número não ligado", nunca robô).
    if (isLidJid(msgInfo.phone)) {
      const lid = msgInfo.phone
      const lidRes = await resolveLidPhone(supabase, body, lid, msgInfo.instance || null)
      if (lidRes.phone) {
        console.info('[lid_resolved]', JSON.stringify({ lid_tail: lid.slice(-8), source: lidRes.source }))
        msgInfo.phone = lidRes.phone
      } else {
        const lidKey = body.key || body.data?.key || {}
        try {
          await holdLidMessage(supabase, {
            lid, instance: msgInfo.instance || null, messageId: lidKey.id ?? null, messageType: msgInfo.type ?? null,
            apiKeyId: keyData?.id ?? null, organizationId: keyData?.organization_id ?? null, body,
          })
        } catch (e) { console.error('[lid_hold_failed]', String((e as Error)?.message ?? e)) }
        return new Response(JSON.stringify({ success: true, action: 'held', reason: 'lid_unresolved' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
    }

    if (body.internal_trigger === 'batch_follow_up') {
      const followUpResult = await maybeHandlePendingBatchFollowUp({
        supabase,
        phone: msgInfo.phone,
        instance: msgInfo.instance || '',
        kind: body.follow_up_kind || body.raw_payload?.follow_up_kind || null,
      })
      return new Response(JSON.stringify({ success: true, action: followUpResult.action || 'batch_follow_up_noop', reply_message: followUpResult.reply || null }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // 1.0a. Ignore bot's own messages
    if (msgInfo.fromMe) {
      console.log('🤖 Ignoring own message (fromMe=true)')
      return new Response(JSON.stringify({ success: true, action: 'ignored', reason: 'from_me' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // 1.0b. Ignore group messages
    if (msgInfo.isGroup) {
      console.log('👥 Ignoring group message (@g.us)')
      return new Response(JSON.stringify({ success: true, action: 'ignored', reason: 'group_message' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // 1.0c. Handle unsupported message types (stickers, reactions, contacts, locations, videos, documents)
    // 1.0. Pré-extrai messageId para uso em mensagens de unsupported (TDZ fix)
    // `messages.update` não traz `key`: o id vem achatado em `keyId` e aponta a
    // mensagem ORIGINAL — é justamente ele que dá o alvo da edição.
    const messageKey = body.key || body.data?.key
      || ((body.data?.keyId || body.keyId)
        ? { id: body.data?.keyId ?? body.keyId, remoteJid: body.data?.remoteJid ?? body.remoteJid, fromMe: (body.data?.fromMe ?? body.fromMe) === true }
        : {})
    const messageId = messageKey.id || null


    // 1.0d. INSTANT ACK ⏳ (Fix 62 — 27/06/2026)
    // Reage com ⏳ no balão do usuário em <1s, antes de qualquer processamento.
    // Resolve o silêncio dos primeiros 1-3s em turnos rápidos ("30 gasolina"),
    // quando o interim text de 3s ainda não disparou. Fire-and-forget.
    const isAlbumEnvelope = !!(body.data?.message?.albumMessage || body.message?.albumMessage)
    if (messageId && msgInfo.instance && msgInfo.phone && !isAlbumEnvelope) {
      const ackInstance = msgInfo.instance
      const ackPhone = msgInfo.phone
      // PR-5: preserva o remoteJid original do webhook (pode ser @lid, número portado etc)
      const ackRemoteJid = (messageKey?.remoteJid as string | undefined) || undefined
      import('../_shared/whatsapp/sendReaction.ts')
        .then(({ sendInstantAck }) => sendInstantAck({
          instance: ackInstance,
          phone: ackPhone,
          messageId,
          fromMe: false,
          remoteJid: ackRemoteJid,
        }))
        .catch(() => { /* silent */ })
    }


    if (msgInfo.type === 'unsupported') {
      console.log(`📭 Unsupported message type: ${msgInfo.unsupportedReason} (subkind=${msgInfo.unsupportedSubkind || 'none'})`)
      // Edição lacrada: o usuário mexeu na mensagem e nós não conseguimos ler.
      // Não dá para adivinhar o texto novo — mas o `keyId` aponta a mensagem
      // ORIGINAL, então sabemos QUAL lançamento ele quis mexer. Respondemos
      // apontando esse alvo e o deixamos marcado para o próximo turno: a
      // réplica curta ("TV") já cai na edição NLP-first.
      if (msgInfo.unsupportedReason === 'edicao_cifrada' || msgInfo.unsupportedReason === 'edicao_vazia') {
        let editTarget = null as Awaited<ReturnType<typeof resolveEditedTarget>>
        let editOrgId: string | null = null
        try {
          const phoneUser = await resolvePhoneUser(supabase, msgInfo.phone, keyData?.organization_id ?? null)
          editOrgId = phoneUser.orgId
          editTarget = await resolveEditedTarget({
            supabase,
            organizationId: editOrgId,
            originalMessageId: messageId,
          })
        } catch (e) {
          console.warn('[edited_target_lookup_failed]', String((e as Error)?.message ?? e))
        }
        console.info('[encrypted_edit_handled]', JSON.stringify({
          reason: msgInfo.unsupportedReason,
          original_message_id: messageId,
          target_found: !!editTarget,
          entry_id: editTarget?.entry_id ?? null,
        }))
        // Marca o alvo como fato do turno: o bloco de memória curta leva esse
        // `entry_refs` ao modelo no próximo turno, sem custo de IA agora.
        if (editOrgId && editTarget) {
          try {
            await recordTurnMemory({
              supabase,
              trace_id: `edit:${messageId}`,
              organization_id: editOrgId,
              phone: msgInfo.phone,
              source: 'text',
              raw_text: '(edição do WhatsApp veio cifrada — texto novo indisponível)',
              action: 'edicao_cifrada_pendente',
              stop_reason: 'whatsapp_edit_encrypted',
              entry_refs: [editTarget.entry_id],
            })
          } catch { /* memória nunca derruba a resposta */ }
        }
        await sendOnceOutbound({
          instance: msgInfo.instance || '',
          phone: msgInfo.phone || '',
          text: renderEncryptedEditReply(editTarget),
          kind: 'final_error',
          messageId: messageId,
        })
        return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'ignored', reason: 'encrypted_edit_unreadable' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      const unsupportedMediaTypes = ['vídeo', 'documento']

      if (unsupportedMediaTypes.includes(msgInfo.unsupportedReason || '')) {
        // PR-D — template acolhedor + UX honesta de PDF (subkind=document_pdf).
        const { renderUnsupportedMediaReply } = await import('../_shared/whatsapp/unsupportedMediaReply.ts')
        const pdfIngestEnabled = flagEnabled('AXIA_WHATSAPP_PDF_INGEST')
        const unsupportedMsg = renderUnsupportedMediaReply({
          kind: msgInfo.unsupportedReason || 'arquivo',
          pdfIngestEnabled,
          subkind: msgInfo.unsupportedSubkind,
        })
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone || '', text: unsupportedMsg, kind: 'final_error', messageId: messageId })
      }
      // For stickers, reactions, contacts, locations — ignore silently
      return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'ignored', reason: `unsupported_${msgInfo.unsupportedReason}${msgInfo.unsupportedSubkind ? `_${msgInfo.unsupportedSubkind}` : ''}` }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // ─── PDF ingest: conta/boleto vira UM lançamento pelo TOTAL ───────────────
    // Extrai a camada de texto (zero IA), consolida o total (determinístico →
    // IA lite só se o rótulo não existir) e converte o turno em TEXTO, pra
    // seguir no pipeline normal com grounding do valor no raw_message.
    if (msgInfo.type === 'document') {
      const pdfEnabled = flagEnabled('AXIA_WHATSAPP_PDF_INGEST')
      const askPhoto = async (reason: string) => {
        const { renderUnsupportedMediaReply } = await import('../_shared/whatsapp/unsupportedMediaReply.ts')
        const msg = renderUnsupportedMediaReply({ kind: 'documento', pdfIngestEnabled: false, subkind: 'document_pdf' })
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone || '', text: msg, kind: 'final_error', messageId })
        console.info('[pdf_ingest_fallback]', JSON.stringify({ reason, file: msgInfo.fileName }))
        return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'ignored', reason: `pdf_${reason}` }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      if (!pdfEnabled) return await askPhoto('ingest_disabled')

      const base64 = await downloadMedia(msgInfo)
      if (!base64) return await askPhoto('download_failed')

      const { extractPdfText } = await import('../_shared/whatsapp/pdfExtract.ts')
      const extracted = await extractPdfText(base64)
      if (!extracted.ok && extracted.passwordProtected) {
        const pwMsg = '🔒 Esse PDF tem senha e eu não consigo abrir.\n\nSe for a fatura do cartão, baixa de novo no app do banco *sem senha* ou me manda *fotos das páginas* — eu leio do mesmo jeito.'
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone || '', text: pwMsg, kind: 'final_error', messageId })
        return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'ignored', reason: 'pdf_password_protected' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      if (!extracted.ok || extracted.scanned) {
        return await askPhoto(extracted.ok ? 'scanned_no_text_layer' : 'extract_failed')
      }

      // NLP-first: o documento vai INTEIRO para o one-pass, como já acontece
      // com imagem. P0 10/08/2026: o pré-parser determinístico resumia um
      // comprovante do Mercado Pago (Padaria Nova Delícia, R$ 11,24) em três
      // palavras — "Documento PDF 11,24" — e o modelo, sem comerciante, sem
      // data e sem tipo, respondia "não achei o valor". Interpretar é trabalho
      // do modelo; aqui só transportamos o texto.
      const { detectDocKind } = await import('../_shared/whatsapp/pdfTotal.ts')
      const docKind = detectDocKind(extracted.text)
      console.info('[pdf_ingest_text_layer]', JSON.stringify({
        kind: docKind, pages: extracted.pages, chars: extracted.text.length,
        file: msgInfo.fileName,
      }))

      // I.61 — fatura de cartão em PDF segue no WhatsApp, lida inteira, e cai
      // no mesmo modo fatura das fotos (uma linha = uma cobrança da fatura).
      // Texto cru do PDF, sem resumo. O teto existe só para não estourar o
      // orçamento de prompt de um documento gigante.
      const pdfBody = extracted.text.replace(/\n{3,}/g, '\n\n').trim().slice(0, docKind === 'card_invoice' ? 40000 : 12000)
      if (!pdfBody) return await askPhoto('empty_text_layer')
      const caption = (msgInfo.text || '').trim()

      // I.12d: texto mandado SEPARADO do PDF no mesmo turno tem identidade
      // própria (descreve/corrige o documento ou é outro lançamento). A fila
      // funde tudo em msgInfo.text; aqui separamos ANTES de virar texto.
      let pdfCaption = caption
      let pdfSeparate: Array<{ seq: number; text: string }> = []
      try {
        const tis = Array.isArray((body as any)?.turn_inputs) ? (body as any).turn_inputs : []
        const docTi = tis.find((ti: any) => ti?.kind === 'document')
        const textTis = tis.filter((ti: any) => ti?.kind === 'text' && String(ti?.text ?? '').trim())
        if (docTi && textTis.length) {
          pdfCaption = String(docTi.text ?? '').trim()
          pdfSeparate = textTis.map((ti: any) => ({ seq: Number(ti.seq), text: String(ti.text).trim() }))
        }
      } catch { /* sem turn_inputs: legenda combinada de sempre */ }

      msgInfo.type = 'text'
      msgInfo.text = [
        `[documento PDF: ${msgInfo.fileName || 'documento.pdf'}]`,
        pdfCaption ? `Legenda do usuário: ${pdfCaption}` : null,
        pdfBody,
        ...pdfSeparate.map((t) => `<MENSAGEM_SEPARADA seq="${t.seq}">\n${t.text}\n</MENSAGEM_SEPARADA>`),
        pdfSeparate.length
          ? 'Mensagem própria junto do documento: descreve/corrige o documento ou é outro lançamento; todo valor dito vira operação ou correção; na dúvida, ask_clarification.'
          : null,
      ].filter(Boolean).join('\n')
      msgInfo.pdfMeta = {
        fileName: msgInfo.fileName || 'documento.pdf',
        kind: docKind,
        pages: extracted.pages ?? null,
        chars: pdfBody.length,
      }

    }


    // 1.1. Atomic dedup (skipped in queue mode — already done by fast path)
    let contentHash: string | null = null

    // Content-hash: include mediaUrl/messageId as fallback for images/audio.
    // Fix 60 — usa o texto INTEIRO (não slice 200) pra detecção de duplicidade.
    // Antes, mensagens de lote com início idêntico mas itens extras no final
    // eram tratadas como iguais (ex.: o usuário adicionar "1500 carro" na
    // última linha não mudava o hash, e o sistema bloqueava como duplicata).
    const textBody = (msgInfo.text || '').trim()
    const contentForDedup = textBody
      || (msgInfo.mediaUrl ? `media::${msgInfo.mediaUrl}` : '')
      || (messageId ? `msgid::${messageId}` : '')
    contentHash = contentForDedup
      ? await sha256(`${msgInfo.phone}::${contentForDedup}`)
      : null

    // Atomic dedup via messageId — skip in queue mode (already done by fast path)
    if (messageId && !isQueueJob) {
      const { error: placeholderErr } = await supabase.from('whatsapp_conversations').insert({
        phone: msgInfo.phone,
        organization_id: null,
        role: 'user',
        content: '__processing__',
        media_type: msgInfo.type === 'text' ? 'text' : msgInfo.type,
        message_id: messageId,
        content_hash: contentHash,
      })
      if (placeholderErr) {
        if (placeholderErr.code === '23505') {
          console.log(`🔁 Atomic dedup: messageId=${messageId} already exists. Skipping.`)
          // Onda Zero — registra a redelivery pra view v_redelivery_analysis_24h.
          try {
            const { mark: __mk } = await import('../_shared/observability/mark.ts')
            __mk({ trace_id: (globalThis as any).__currentTraceId ?? null } as any, 'webhook.redelivery_detected', {
              suspected_cause: 'message_id_dup',
            })
          } catch { /* noop */ }
          supabase.from('whatsapp_redelivery_log').insert({
            phone: msgInfo.phone,
            message_id: messageId,
            content_hash: contentHash ?? null,
            organization_id: null,
            suspected_cause: 'message_id_dup',
            raw_payload: body ?? null,
          }).then(() => {}, () => {})
          return new Response(JSON.stringify({ success: true, action: 'duplicate_skipped', message_id: messageId }), {
            status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }
        console.warn(`⚠️ Placeholder insert warning: ${placeholderErr.message}`)
      } else {
        console.log(`🔒 Atomic placeholder reserved: messageId=${messageId}, contentHash=${contentHash?.slice(0,12)}...`)
      }
    }

    // Fix 46 — Mensagem nova sobreviveu ao dedup: cancela retries armados pra mensagens antigas
    // do mesmo telefone. Evita "bot travado respondendo mensagem velha". Fire-and-forget.
    // Fix duplicação — Turn-lock idempotente em modo fila.
    // Quando o queue-worker dá timeout em 60s mas o pipeline original ainda
    // está vivo, o retry re-chama process-whatsapp e duplicava lançamentos +
    // resposta. Aqui adquirimos uma trava única por (organization_id?, phone,
    // message_id ou content_hash). Se outro turno já tem a trava ativa,
    // retornamos 200 sucesso "skipped" sem executar pipeline, sem gravar,
    // sem enviar resposta.
    if (isQueueJob) {
      const lockBase = messageId
        ? `msg:${messageId}`
        : (contentHash ? `hash:${msgInfo.phone}:${contentHash}` : null)
      if (lockBase) {
        try {
          const __lockT0 = Date.now()
          const { data: holderData } = await supabase.rpc('try_acquire_turn_lock', {
            p_key: lockBase,
            p_phone: msgInfo.phone || null,
            p_org: keyData.organization_id || null,
            p_ttl_sec: 300,
          })
          const __lockMs = Date.now() - __lockT0
          try {
            const { mark: __mk } = await import('../_shared/observability/mark.ts')
            __mk({ trace_id: (globalThis as any).__currentTraceId ?? null } as any, 'lock.acquire', {
              latency_ms: __lockMs,
              acquired: !!holderData,
              contention: !holderData || __lockMs > 50,
              source: 'pipeline_inline',
            })
          } catch { /* noop */ }
          if (holderData) {
            turnLockKey = lockBase
            turnLockHolder = holderData as string
            console.log('[turn_lock_acquired_pipeline]', JSON.stringify({ key: lockBase, holder: turnLockHolder, lock_ms: __lockMs }))

          } else {
            console.log('[turn_lock_conflict_skipped]', JSON.stringify({ key: lockBase, phone_tail: String(msgInfo.phone || '').slice(-4), message_id: messageId }))
            // Onda Zero — telemetria de redelivery por turn-lock conflict.
            try {
              const { mark: __mk } = await import('../_shared/observability/mark.ts')
              __mk({ trace_id: (globalThis as any).__currentTraceId ?? null } as any, 'webhook.redelivery_detected', {
                suspected_cause: 'turn_in_flight',
              })
            } catch { /* noop */ }
            supabase.from('whatsapp_redelivery_log').insert({
              phone: msgInfo.phone,
              message_id: messageId,
              content_hash: contentHash ?? null,
              organization_id: keyData.organization_id ?? null,
              suspected_cause: 'turn_in_flight',
              raw_payload: body ?? null,
            }).then(() => {}, () => {})
            return new Response(JSON.stringify({
              success: true,
              processing_success: true,
              delivery_success: true,
              action: 'skipped_duplicate_turn_in_flight',
              skipped_reason: 'turn_in_flight',
              message_id: messageId,
            }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
        } catch (lockErr) {
          // Não-fatal: se a trava falhar, segue o fluxo normal (com risco
          // residual de duplicação, mas sem quebrar o turno).
          console.warn('[turn_lock_acquire_failed]', String((lockErr as Error)?.message || lockErr))
        }
      }
    }

    if (msgInfo.phone) {
      cancelPendingRetries(supabase, msgInfo.phone, 'new_message_arrived').catch(() => {})
    }

    if (!isQueueJob) {

      // PR-3 Fix #8 — Dedup whitelist pra tokens de AÇÃO single-word:
      // settlement signals ("pago", "paguei", "ja gasto", "recebi", "quitei",
      // "cancela", "apaga") e seletores numéricos ("1", "2", "3") são
      // comandos legítimos que se repetem entre recibos. Hoje a janela de 5min
      // tratava qualquer reenvio como duplicata e respondia "Recebi essa mesma
      // mensagem agorinha" em vez de processar a ação (prints 21/06).
      const dedupWhitelistText = (msgInfo.text || '').trim().toLowerCase()
      const isSettlementToken = /^(pago|paguei|pagou|ja\s+gasto|j[áa]\s+gasto|quitei|recebi|caiu|cancela|apaga|remove|tira)$/i.test(dedupWhitelistText)
      const isMenuChoiceToken = /^[1-9]\.?$/.test(dedupWhitelistText)
      const skipHashDedup = isSettlementToken || isMenuChoiceToken
      if (skipHashDedup && contentHash) {
        console.info('[dedup_whitelist_bypass]', JSON.stringify({
          phone: msgInfo.phone,
          token: dedupWhitelistText.slice(0, 24),
          reason: isSettlementToken ? 'settlement_token' : 'menu_choice_token',
        }))
      }

      // Fix 43.11 — Content-hash dedup AUDÍVEL (5min window).
      // Janela ampliada de 60s → 5min porque o usuário às vezes reenvia o mesmo
      // áudio depois de 1-2min ("será que travou?"). Texto agora reconhece
      // explicitamente que é o MESMO conteúdo, não um genérico "processando".
      if (contentHash && !skipHashDedup) {
        const fiveMinAgoIso = new Date(Date.now() - 5 * 60_000).toISOString()
        const { data: hashDup, error: hashErr } = await supabase
          .from('whatsapp_conversations')
          .select('id, message_id, created_at')
          .eq('content_hash', contentHash)
          .eq('role', 'user')
          .gte('created_at', fiveMinAgoIso)
          .order('created_at', { ascending: true })
          .limit(3)

        if (!hashErr && hashDup && hashDup.length > 1) {
          // 10/08/2026 — Reenvio de turno que NÃO gravou nada é retentativa,
          // nunca duplicata. Se nenhum turno desse telefone persistiu lançamento
          // desde a primeira ocorrência do hash, o risco de lançar 2x não existe:
          // segue o fluxo normal em vez de calar ou pedir confirmação.
          let priorWriteExists = true
          try {
            const sinceIso = (hashDup[0]?.created_at as string | undefined)
              ?? new Date(Date.now() - 5 * 60_000).toISOString()
            const { data: priorTraces } = await supabase
              .from('whatsapp_traces')
              .select('trace_id, final_stage')
              .eq('phone', msgInfo.phone)
              .gte('created_at', sinceIso)
              .limit(20)
            priorWriteExists = (priorTraces ?? []).some((t: { final_stage: string | null }) =>
              typeof t.final_stage === 'string' && t.final_stage.includes('commit_success'))
          } catch { /* fail-safe: mantém o guard */ }
          if (!priorWriteExists) {
            console.info('[dedup_bypass_no_prior_write]', JSON.stringify({
              kind: 'hash', phone: msgInfo.phone, type: msgInfo.type,
              occurrence: hashDup.length,
            }))
          }

          // Fix 43.12 (completo) — bypass se o usuário escolheu "2 (registrar mesmo assim)"
          // no menu de dedup-confirm. Flag gravada em pipeline-v2::resolveMenuChoice
          // com TTL de 10 min. Se válida E content_hash bate, libera o reprocessamento.
          let forceBypass = !priorWriteExists

          try {
            const { data: stateRow } = await supabase
              .from('whatsapp_conversation_state')
              .select('menu_payload')
              .eq('phone', msgInfo.phone)
              .maybeSingle()
            const bypass = stateRow?.menu_payload?.force_dedup_bypass as
              | { content_hash: string; granted_at: string; ttl_ms: number }
              | undefined
            if (bypass && bypass.content_hash === contentHash) {
              const ageMs = Date.now() - new Date(bypass.granted_at).getTime()
              if (Number.isFinite(ageMs) && ageMs <= (bypass.ttl_ms ?? 10 * 60_000)) {
                forceBypass = true
                // Limpa a flag pra que o próximo reenvio do mesmo hash volte ao normal.
                const cleanPayload = { ...(stateRow?.menu_payload || {}) }
                delete cleanPayload.force_dedup_bypass
                await supabase
                  .from('whatsapp_conversation_state')
                  .update({ menu_payload: cleanPayload })
                  .eq('phone', msgInfo.phone)
                console.info('[dedup_user_forced_consumed]', JSON.stringify({
                  kind: 'hash', phone: msgInfo.phone, type: msgInfo.type,
                }))
              }
            }
          } catch {}
          if (forceBypass) {
            // Pula todo o guard de hash-dup — segue o fluxo normal.
          } else {
          console.info('[dedup_detected]', JSON.stringify({
            kind: 'hash',
            phone: msgInfo.phone,
            type: msgInfo.type,
            occurrence: hashDup.length,
            window_min: 5,
          }))
          // Onda Zero — telemetria de redelivery por content_hash.
          try {
            const { mark: __mk } = await import('../_shared/observability/mark.ts')
            __mk({ trace_id: (globalThis as any).__currentTraceId ?? null } as any, 'webhook.redelivery_detected', {
              suspected_cause: 'content_hash_dup',
              occurrence: hashDup.length,
            })
          } catch { /* noop */ }
          // Calcula delta_ms entre o primeiro evento e este.
          const __firstSeenIso = hashDup[0]?.created_at as string | undefined
          const __firstSeenMs = __firstSeenIso ? new Date(__firstSeenIso).getTime() : null
          const __deltaMs = __firstSeenMs ? Date.now() - __firstSeenMs : null
          supabase.from('whatsapp_redelivery_log').insert({
            phone: msgInfo.phone,
            message_id: messageId,
            content_hash: contentHash,
            organization_id: keyData.organization_id ?? null,
            first_seen_at: __firstSeenIso ?? null,
            delta_ms: __deltaMs,
            suspected_cause: 'content_hash_dup',
            raw_payload: body ?? null,
          }).then(() => {}, () => {})
          // Throttle: só manda mensagem se for a 2ª ocorrência (não spam quando o WhatsApp
          // reenvia 3-4x o mesmo evento por instabilidade da Evolution).
          // Fix 43.12 (completo) — action sheet 1️⃣/2️⃣ permitindo o usuário FORÇAR
          // o registro caso tenha mandado de propósito ("comprei 2x"). Antes era
          // texto sem saída ("aguarda 5 min"). Bypass via menu_payload.media_dedup
          // consumido em pipeline-v2::resolveMenuChoice → forceDuplicates=true.
          const isSecondOccurrence = hashDup.length === 2
          if (isSecondOccurrence) {
            // Lookup leve só pra obter orgId (preciso pra persistir menu_payload).
            // Se falhar, cai pro texto antigo sem opção (degradação graciosa).
            let dedupOrgId: string | null = null
            try {
              const { canonical: dedupCanonical, legacy: dedupLegacy } = phoneVariantsForLookup(msgInfo.phone)
              let dedupProfile: any = null
              if (dedupCanonical) {
                const { data } = await supabase
                  .from('profiles')
                  .select('organization_id')
                  .eq('phone_normalized', dedupCanonical)
                  .not('organization_id', 'is', null)
                  .limit(1)
                  .maybeSingle()
                dedupProfile = data
              }
              if (!dedupProfile) {
                const { data } = await supabase
                  .from('profiles')
                  .select('organization_id')
                  .in('phone', dedupLegacy)
                  .not('organization_id', 'is', null)
                  .limit(1)
                  .maybeSingle()
                dedupProfile = data
              }
              dedupOrgId = dedupProfile?.organization_id ?? null

            } catch {}

            const menuText = buildMediaDedupMenuText(msgInfo.type as 'audio' | 'image' | 'text')
            let menuPersisted = false
            if (dedupOrgId) {
              const persisted = await persistMediaDedupMenuState({
                supabase,
                phone: msgInfo.phone,
                organizationId: dedupOrgId,
                messageType: msgInfo.type as 'audio' | 'image' | 'text',
                contentHash: contentHash!,
                originalMessageId: hashDup[0]?.message_id ?? null,
              })
              menuPersisted = !!persisted
            }

            try {
              const textToSend = menuPersisted
                ? menuText
                : // Fallback antigo se não conseguimos persistir o menu (sem orgId).
                  `👀 *Já anotei ${msgInfo.type === 'audio' ? 'esse mesmo áudio' : msgInfo.type === 'image' ? 'essa mesma imagem' : 'essa mesma mensagem'} agorinha.*\n\n`
                  + `_Se foi sem querer, beleza, ignora essa._\n`
                  + `_Se você quis mesmo registrar 2x (ex.: comprou 2 vezes), aguarda uns 5 min e manda de novo — aí eu trato como lançamento novo._`
              await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: textToSend, kind: 'final_receipt', messageId: messageId })
              if (menuPersisted) {
                console.info('[dedup_menu_offered]', JSON.stringify({
                  kind: 'hash', phone: msgInfo.phone, type: msgInfo.type, occurrence: hashDup.length,
                }))
              } else {
                console.info('[media_dedup_notified]', JSON.stringify({
                  phone: msgInfo.phone, type: msgInfo.type, occurrence: hashDup.length,
                  fallback: 'no_org_text_only',
                }))
              }
            } catch {}
          } else {
            // 3ª+ ocorrência: silêncio absoluto é abandono. Só o redelivery
            // técnico da Evolution (MESMO message_id) continua mudo.
            const sameEventRedelivery = (hashDup ?? []).some((row: { message_id?: string | null }) =>
              !!messageId && row.message_id === messageId)
            if (sameEventRedelivery) {
              console.info('[dedup_silent_same_message_id]', JSON.stringify({
                phone: msgInfo.phone, type: msgInfo.type, occurrence: hashDup.length,
              }))
            } else {
              try {
                const oQue = msgInfo.type === 'audio'
                  ? 'esse áudio'
                  : msgInfo.type === 'image'
                    ? 'essa imagem'
                    : 'essa mensagem'
                await sendOnceOutbound({
                  instance: msgInfo.instance || '',
                  phone: msgInfo.phone,
                  text: `👀 *Já cuidei d${oQue}* aqui — o lançamento tá salvo, pode conferir na lista.\n\n`
                    + `_Se quiser mudar alguma coisa, é só me dizer o que ajustar. Se era pra registrar de novo mesmo, me manda em outras palavras que eu trato como novo._`,
                  kind: 'final_receipt',
                  messageId: messageId,
                })
                console.info('[dedup_repeat_acknowledged]', JSON.stringify({
                  phone: msgInfo.phone, type: msgInfo.type, occurrence: hashDup.length,
                }))
              } catch {}
            }
          }

          // Move I.70: fecha o placeholder '__processing__' preservando a linha
          // para o contador `hashDup.length` continuar enxergando o reenvio.
          if (messageId) {
            await supabase.from('whatsapp_conversations')
              .update({
                content: textBody || `[${msgInfo.type}]`,
                organization_id: keyData.organization_id ?? null,
              })
              .eq('message_id', messageId)
              .eq('role', 'user')
              .eq('content', '__processing__')
              .then(() => {}, () => {})
          }

          return new Response(JSON.stringify({ success: true, action: 'content_hash_duplicate_skipped' }), {
            status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
          } // end else (forceBypass false)
        }
      }

      // ─── PRESENÇA IMEDIATA: "digitando…" já na porta de entrada ───
      // Fire-and-forget, antes de enfileirar: o usuário vê a Axia digitando
      // enquanto a fila e o worker acordam. Falha aqui nunca afeta o turno.
      try {
        const jidForPresence = (body.key || body.data?.key || {}).remoteJid || `${msgInfo.phone}@s.whatsapp.net`
        void sendPresenceState(msgInfo.instance || '', jidForPresence, 'composing')
      } catch {}

      // ─── QUEUE INGESTION: Enqueue message and return 200 immediately ───

      try {
        // Dedup de fila é por IDENTIDADE da entrega (message_id), nunca por texto.
        // 29/09/2026 (auditoria Daniel): duas mensagens diferentes com o mesmo
        // texto, cada uma citando um recibo, viraram uma só — a 2ª recebeu um
        // aviso fixo e sumiu. Mensagem distinta sempre entra; a fila já é serial.
        const textSnippet = (msgInfo.text || '').slice(0, 100)
        if (messageId) {
          const { data: existingJobs } = await supabase
            .from('message_queue')
            .select('id')
            .eq('phone', msgInfo.phone)
            .eq('message_id', messageId)
            .limit(1)
          if (existingJobs && existingJobs.length > 0) {
            console.log(`🔁 Queue dedup (same message_id redelivered): phone=${msgInfo.phone}`)
            return new Response(JSON.stringify({ success: true, action: 'queue_dedup_same_message_id' }), {
              status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }
        }

        // PR-1: dedup preciso de mídia sem messageId.
        // ANTES: qualquer áudio/imagem do mesmo phone+type em <3s era descartado silenciosamente
        // (bug: dois áudios distintos back-to-back viravam 1 — o 2º nunca era transcrito).
        // AGORA: só bloqueia se houver identidade real (mesmo payload key.id OU mesma media_url).
        // Higienização de flags: o caminho legado por janela de tempo foi removido.
        if (!textSnippet) {
            const payloadKeyId: string | null =
              (body?.data?.key?.id ?? body?.key?.id ?? null) as string | null
            const mediaUrl = msgInfo.mediaUrl || null

            // Sem NENHUM identificador estável → NUNCA deduplica por tipo+tempo.
            // Deixa passar; qualquer duplicata real é pega pós-transcrição (PR-2).
            if (payloadKeyId || mediaUrl) {
              const thirtySecsAgo = new Date(Date.now() - 30_000).toISOString()
              const query = supabase
                .from('message_queue')
                .select('id, message_id, media_url')
                .eq('phone', msgInfo.phone)
                .eq('message_type', msgInfo.type)
                .in('status', ['pending', 'processing'])
                .gte('created_at', thirtySecsAgo)
                .limit(5)
              const { data: recentMediaJobs } = await query
              const match = (recentMediaJobs ?? []).find((j: any) => {
                if (payloadKeyId && j.message_id && j.message_id === payloadKeyId) return true
                if (mediaUrl && j.media_url && j.media_url === mediaUrl) return true
                return false
              })
              if (match) {
                const reason = payloadKeyId && match.message_id === payloadKeyId
                  ? 'same_message_id'
                  : 'same_media_url'
                console.log('[queue_dedup_media_precise]', JSON.stringify({
                  phone: msgInfo.phone, reason, matched_job_id: match.id, payload_key_id: payloadKeyId,
                }))
                return new Response(JSON.stringify({ success: true, action: 'queue_dedup_media_precise', reason }), {
                  status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                })
              }
            }
        }

        await supabase.from('message_queue').insert({
          phone: msgInfo.phone,
          instance_name: msgInfo.instance || null,
          message_id: messageId || null,
          message_type: msgInfo.type,
          text_content: msgInfo.text || null,
          media_url: msgInfo.mediaUrl || null,
          sender_name: msgInfo.senderName || null,
          caption: msgInfo.text || null,
          raw_payload: body,
          api_key_id: keyData.id,
          organization_id: keyData.organization_id,
          status: 'pending',
        })
        console.log(`📥 Message enqueued for phone=${msgInfo.phone}, type=${msgInfo.type}`)
      } catch (queueErr) {
        console.error('⚠️ Failed to enqueue message, falling back to sync processing:', queueErr)
        // Don't return — fall through to synchronous processing as safety net
      }

      // Fire queue-worker (fire-and-forget)
      try {
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!
        fetch(`${supabaseUrl}/functions/v1/queue-worker`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({ trigger: 'webhook' }),
          signal: AbortSignal.timeout(2000),
        }).catch(() => {}) // fire-and-forget
      } catch {}

      return new Response(JSON.stringify({ success: true, queued: true, message_id: messageId }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    } // end if (!isQueueJob)

    // 1.5. Send typing indicator immediately
    const remoteJid = (body.key || body.data?.key || {}).remoteJid || `${msgInfo.phone}@s.whatsapp.net`
    // Fire-and-forget: presença é transporte, nunca atrasa o turno.
    void sendTypingIndicator(msgInfo.instance || '', remoteJid)

    typing = startTypingKeepalive(msgInfo.instance || '', remoteJid)

    // 2. Resolve phone user
    const phoneUser = await resolvePhoneUser(supabase, msgInfo.phone, keyData.organization_id)

    // Audit log: warn if resolved org differs from API key org
    if (phoneUser.orgId && keyData.organization_id && phoneUser.orgId !== keyData.organization_id) {
      console.warn(`⚠️ ORG MISMATCH AUDIT: Phone ${msgInfo.phone} resolved to org ${phoneUser.orgId} but API key belongs to org ${keyData.organization_id}`)
    }

    // Conta bloqueada: silêncio total. Não vira lead, não vira venda, não gasta IA.
    if (phoneUser.status === 'banned') {
      typing.stop()
      return new Response(JSON.stringify({ success: true, ignored: 'banned_account' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (phoneUser.status !== 'active') {
      typing.stop()

      // ─── Lead capture + intent detection ──────────────────────────────────
      // Captura/atualiza lead na tabela whatsapp_leads pra ambos os cenários:
      //   - phone_not_found  → source='whatsapp_organic' (não tem cadastro)
      //   - inactive_plan    → source='whatsapp_churned' (já foi cliente, churned)
      // Detecta intent e usa pra rotear o copy. Tudo fire-and-forget.
      let leadIntent: LeadIntent = 'greeting'
      let leadMessageCount = 1
      const detected = phoneUser.status === 'phone_not_found' ? detectLeadIntent(msgInfo.text) : 'other'
      const leadNameForCapture = phoneUser.userName || msgInfo.senderName || null

      // Gate de não-cliente (revisto 29/09/2026 — auditoria Nilton):
      //   - NENHUM número que escreve fica em silêncio; não existe mute por tempo.
      //   - Robô confirmado (resposta automática) recebe uma resposta por janela.
      //   - Custo controlado pelo teto diário de IA do lead (template leve depois).
      //   - inactive_plan (ex-cliente/conta pausada) vai à decisão única.
      const { detectLikelyBot, detectBotByCadence } = await import('../_shared/whatsapp/botDetector.ts')
      const { resolveLeadTouch, resolveLeadIntent, LEAD_AI_DAILY_CAP, BOT_HOLD_NEUTRAL_REPLY } = await import('../_shared/whatsapp/leadNurture.ts')
      const botDetection = detectLikelyBot(msgInfo.text || '')

      // 1) Estado da régua BEFORE incrementing count.
      //    29/09/2026: `muted_until` NÃO é mais lido — nenhum número que
      //    escreve fica em silêncio (auditoria Nilton, mute de 1 ano).
      let isLikelyBotFlag = botDetection.is_likely_bot
      let priorBotHits = 0
      let leadNurtureStep = 0
      let leadLastContactedAt: string | null = null
      try {
        const { data: leadPre } = await supabase
          .from('whatsapp_leads')
          .select('is_likely_bot, bot_signature_hits, nurture_step, last_contacted_at')
          .eq('phone', msgInfo.phone)
          .maybeSingle()
        if (leadPre?.is_likely_bot) isLikelyBotFlag = true
        priorBotHits = Number(leadPre?.bot_signature_hits || 0)
        leadNurtureStep = Number(leadPre?.nurture_step || 0)
        leadLastContactedAt = leadPre?.last_contacted_at || null
      } catch (_e) { /* fail-open */ }

      // 1.b) Detecção por CADÊNCIA (31/07/2026): rajada de 3+ mensagens em 20s
      //      é robô mesmo sem assinatura textual (caso Porto Seguro: 4 msgs em 2s).
      if (!isLikelyBotFlag) {
        try {
          const cadenceCutoff = new Date(Date.now() - 60_000).toISOString()
          const { data: recentUserMsgs } = await supabase
            .from('whatsapp_conversations')
            .select('created_at')
            .eq('phone', msgInfo.phone)
            .eq('role', 'user')
            .gte('created_at', cadenceCutoff)
            .order('created_at', { ascending: false })
            .limit(10)
          const stamps = (recentUserMsgs || [])
            .map((m: any) => new Date(m.created_at).getTime())
            .concat([Date.now()])
          if (detectBotByCadence(stamps)) {
            isLikelyBotFlag = true
            console.warn('[likely_bot_by_cadence]', JSON.stringify({
              phone: msgInfo.phone, samples: stamps.length,
            }))
          }
        } catch (_e) { /* fail-open */ }
      }

      // 2) Persist bot detection signal if matched this turn (cumulative hits + flag)
      if (botDetection.is_likely_bot || isLikelyBotFlag) {
        try {
          console.warn('[likely_bot_detected]', JSON.stringify({
            phone: msgInfo.phone,
            evidence: botDetection.evidence,
            signatures: botDetection.signatures,
            prior_hits: priorBotHits,
          }))
          await supabase
            .from('whatsapp_leads')
            .upsert({
              phone: msgInfo.phone,
              is_likely_bot: true,
              bot_signature_hits: priorBotHits + botDetection.signatures.length,
              last_message: (msgInfo.text || '').slice(0, 500),
              last_contacted_at: new Date().toISOString(),
            }, { onConflict: 'phone' })
        } catch (_e) { /* noop */ }
      }


      if (phoneUser.status === 'phone_not_found') {
        const { messageCount } = await captureWhatsappLead(
          supabase, msgInfo.phone, leadNameForCapture, msgInfo.text || null, detected,
          'whatsapp_organic', null,
        )
        leadMessageCount = messageCount
        leadIntent = (messageCount >= 2 && (detected === 'greeting' || detected === 'other'))
          ? 'returning'
          : detected
        console.log(`👤 Lead capture (organic): phone=${msgInfo.phone} intent=${leadIntent} count=${messageCount} bot=${isLikelyBotFlag}`)
      } else if (phoneUser.status === 'inactive_plan') {
        const churnReason = phoneUser.inactiveReason || 'unknown'
        const { messageCount } = await captureWhatsappLead(
          supabase, msgInfo.phone, leadNameForCapture, msgInfo.text || null, detected,
          'whatsapp_churned', churnReason,
        )
        leadMessageCount = messageCount
        leadIntent = (messageCount >= 3 && (detected === 'greeting' || detected === 'other'))
          ? 'returning'
          : detected
        console.log(`👤 Lead capture (churned): phone=${msgInfo.phone} reason=${churnReason} intent=${leadIntent} count=${messageCount}`)
      }

      // 4) RÉGUA DE NUTRIÇÃO (31/07/2026) — substitui o threshold fixo antigo.
      //    Toque 1 = welcome | 2 = nudge | 3 = despedida + mute | 4+ = silêncio.
      //    Gap > 24h reinicia a régua (lead que volta é visita nova, não reincidente).
      //    NUNCA mais mutar sem despedida.
      let leadTouchAction: 'welcome' | 'nudge' | 'farewell' | 'light' | 'bot_hold' = 'welcome'
      let leadTouchNumber = 1
      if (phoneUser.status === 'phone_not_found') {
        const touch = resolveLeadTouch({
          lastContactedAt: leadLastContactedAt,
          nurtureStep: leadNurtureStep,
          isLikelyBot: isLikelyBotFlag,
          now: Date.now(),
        })
        leadTouchAction = touch.action
        leadTouchNumber = touch.touch
        console.info('[lead_touch]', JSON.stringify({
          phone: msgInfo.phone,
          touch: touch.touch,
          action: touch.action,
          session_reset: touch.resetSession,
          is_likely_bot: isLikelyBotFlag,
        }))

        try {
          const leadUpdate: Record<string, unknown> = { nurture_step: touch.nextStep }
          if (touch.resetSession) leadUpdate.session_started_at = new Date().toISOString()
          if (touch.action === 'farewell') leadUpdate.farewell_sent_at = new Date().toISOString()
          await supabase.from('whatsapp_leads').update(leadUpdate).eq('phone', msgInfo.phone)
        } catch (_e) { /* noop */ }

        // Robô CONFIRMADO (resposta automática de outra empresa) já respondido
        // nesta janela: recebe UMA frase neutra fixa por 24h (29/09/2026 — "nenhum
        // número fica em silêncio"). O teto de 24h é o que impede laço robô↔robô.
        if (touch.action === 'bot_hold') {
          const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
          let alreadyNeutral = false
          try {
            const { count } = await supabase.from('whatsapp_conversations')
              .select('id', { count: 'exact', head: true })
              .eq('phone', msgInfo.phone).eq('role', 'assistant')
              .eq('content', BOT_HOLD_NEUTRAL_REPLY).gte('created_at', since)
            alreadyNeutral = (count ?? 0) > 0
          } catch { /* sem leitura: responde (silêncio nunca é o padrão) */ }
          const reply = alreadyNeutral ? null : BOT_HOLD_NEUTRAL_REPLY
          await saveConversation(
            supabase, msgInfo.phone, phoneUser.orgId,
            msgInfo.text || `[${msgInfo.type}]`, reply ?? '[bot_neutral_already_sent_24h]',
            msgInfo.type === 'text' ? null : msgInfo.type,
            { status: 'bot_hold', is_likely_bot: true, lead_touch: touch.touch },
            messageId || undefined,
          )
          return new Response(JSON.stringify({
            success: true, action: 'bot_hold', reply_message: reply, transaction_id: null,
          }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
      }

      // Intenção declarada do lead: "como vinculo" / "já fiz meu cadastro" NÃO podem
      // receber a mesma oferta comercial — isso é o robô que a auditoria pegou.
      const leadMsgIntent = phoneUser.status === 'phone_not_found'
        ? resolveLeadIntent(msgInfo.text || '')
        : 'general'

      const leadName = phoneUser.userName || msgInfo.senderName || null
       const fallbackTemplate = phoneUser.status === 'inactive_plan'
         ? 'Não consegui responder sua mensagem agora. O acesso a este espaço está indisponível; nenhuma alteração foi feita. Confira seu acesso no app e reenvie o pedido depois da confirmação.'
         : leadMsgIntent === 'how_to_link'
        ? v2RenderLeadHowToLink(leadName)
        : leadMsgIntent === 'already_registered'
          ? v2RenderLeadAlreadyRegistered(leadName)
          : (leadTouchAction === 'nudge' || leadTouchAction === 'light')
            ? v2RenderLeadNudge(leadName)
            : leadTouchAction === 'farewell'
              ? v2RenderLeadFarewell(leadName)
              : getWelcomingMessage(
                phoneUser.status,
                leadName,
                phoneUser.inactiveReason,
                leadIntent,
                leadMessageCount,
              )

      // 5) phone_not_found agora PODE usar Gemini, com teto duro de custo:
      //    no máximo LEAD_AI_DAILY_CAP respostas de IA por telefone a cada 24h.
      //    Estourou o teto, robô detectado ou falha → template determinístico.
      //    inactive_plan (churned) mantém o middleware Gemini — eles foram clientes.
      let leadAiAllowed = false
      if (phoneUser.status === 'phone_not_found' && !isLikelyBotFlag) {
        try {
          const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
          const { count } = await supabase
            .from('whatsapp_conversations')
            .select('id', { count: 'exact', head: true })
            .eq('phone', msgInfo.phone)
            .gte('created_at', since)
            .contains('metadata', { lead_ai_used: true })
          leadAiAllowed = (count ?? 0) < LEAD_AI_DAILY_CAP
        } catch (_e) {
          leadAiAllowed = false
        }
      }

      let welcomeMsg: string
      let freeChatSource = 'template_deterministic'
      let freeChatReason = ''
       const { data: orgIsFree } = (phoneUser.status === 'inactive_plan' && phoneUser.orgId)
         ? await supabase.rpc('org_is_free', { _org_id: phoneUser.orgId })
         : { data: false }
       // Casal/Empresa com teste ou assinatura encerrada ouvem o MESMO fato
       // (o que acabou, quando, o que ficou guardado, link do plano certo).
       const { data: endedSpace } = (!orgIsFree && phoneUser.status === 'inactive_plan' && phoneUser.orgId)
         ? await supabase.from('organizations').select('plan_status, plan_key_before_suspension')
             .eq('id', phoneUser.orgId).maybeSingle()
         : { data: null }
       const sharedSpaceEnded = !!endedSpace && endedSpace.plan_status === 'suspended' && !!endedSpace.plan_key_before_suspension
       if (orgIsFree || sharedSpaceEnded) {
         // Move I.52: no Gratuito, checa com 1 chamada (flash-lite, trace_id medido)
         // se a pessoa pediu para excluir a conta ou pausar mensagens. Se sim, entrega
         // a resposta dela + links sem consumir `claimNotice`. Qualquer outro assunto
         // segue exatamente o aviso fixo de hoje.
         const exitCheck = await resolveBlockedAccessReply({
           supabase, phone: msgInfo.phone, organizationId: phoneUser.orgId!,
           rawMessage: msgInfo.text || `[${msgInfo.type}]`,
           userName: leadName,
           gate: mapInactiveReasonToGate(phoneUser.inactiveReason),
           traceId: crypto.randomUUID(),
           messageType: msgInfo.type === 'text' ? 'text' : msgInfo.type === 'audio' ? 'audio' : 'image',
           mediaDataUri: await blockedMediaDataUri(msgInfo),
           exitOnly: true,
         })
         if (exitCheck.exitRedirect && exitCheck.text) {
           welcomeMsg = exitCheck.text
           freeChatSource = 'free_tier_exit_redirect'
         } else {
           const canInvite = await claimNotice(supabase, {
             organization_id: phoneUser.orgId!, phone: msgInfo.phone,
             key: FREE_TIER_NOTICE_KEY, ttlSeconds: FREE_TIER_NOTICE_TTL_SECONDS,
           })
           const { data: endedOrg } = await supabase.from('organizations')
             .select('plan_key_before_suspension, trial_expires_at, expired_at, type')
             .eq('id', phoneUser.orgId!).maybeSingle()
           // Cupom/cortesia grava plano pago sem cobrança: só pagamento real vira "assinatura".
           const everPaid = await orgEverPaid(supabase, phoneUser.orgId!)
           const noticeInput = { org: { ...(endedOrg ?? {}), ever_paid: everPaid }, firstName: leadName, messageType: msgInfo.type }
           welcomeMsg = canInvite ? accessEndedInvite(noticeInput) : accessEndedShort(noticeInput)
           freeChatSource = 'free_tier_notice'
         }
       } else if (phoneUser.status === 'inactive_plan' && phoneUser.orgId) {
         const blocked = await resolveBlockedAccessReply({
           supabase, phone: msgInfo.phone, organizationId: phoneUser.orgId,
           rawMessage: msgInfo.text || `[${msgInfo.type}]`,
           userName: leadName,
           gate: mapInactiveReasonToGate(phoneUser.inactiveReason),
           traceId: crypto.randomUUID(),
           messageType: msgInfo.type === 'text' ? 'text' : msgInfo.type === 'audio' ? 'audio' : 'image',
           mediaDataUri: await blockedMediaDataUri(msgInfo),
         })
         welcomeMsg = blocked.text
         freeChatSource = blocked.source
         freeChatReason = blocked.error || ''
       } else if (isLikelyBotFlag || (phoneUser.status === 'phone_not_found' && !leadAiAllowed)) {
        welcomeMsg = fallbackTemplate
        freeChatSource = 'template_deterministic'
        freeChatReason = isLikelyBotFlag ? 'likely_bot' : 'lead_ai_cap_reached'
       } else {
         const isLead = phoneUser.status === 'phone_not_found'
        const blockedOut = await runBlockedFreeChat({
          user_message: msgInfo.text || '',
          user_first_name: leadName,
          blocked_reason: isLead ? 'phone_not_found' : 'inactive_plan',
          inactive_sub_reason: isLead ? leadMsgIntent : (phoneUser.inactiveReason || null),
          message_count: leadMessageCount,
          fallback_text: fallbackTemplate,
          supabase,
          organization_id: phoneUser.orgId ?? null,
          phone: msgInfo.phone,
          trace_id: crypto.randomUUID(),
        })
         welcomeMsg = blockedOut.text
        freeChatSource = blockedOut.source
        freeChatReason = blockedOut.fallback_reason || ''
      }
      const leadAiUsed = freeChatSource === 'ai' || freeChatSource === 'ai_retry'

      console.log(`🚫 Blocked: ${phoneUser.status} | Reason: ${phoneUser.inactiveReason || 'n/a'} | Phone: ${msgInfo.phone} | User: ${phoneUser.userName || 'unknown'} | Plan: ${phoneUser.planStatus || 'none'} | FreeChat: ${freeChatSource}${freeChatReason ? `(${freeChatReason})` : ''} | Touch: ${leadTouchNumber}/${leadTouchAction}`)

      // 5.b) TRAVA ANTI-REPETIÇÃO (31/07/2026): se a última resposta enviada pra
      //      esse telefone foi idêntica há < 10min, não reenvia. Mata por
      //      construção o loop de 4 copies iguais em 6s do trace Porto Seguro,
      //      independente de qualquer detector acertar.
      let suppressedDuplicate = false
      try {
        const dupCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
        const { data: lastOut } = await supabase
          .from('whatsapp_conversations')
          .select('content')
          .eq('phone', msgInfo.phone)
          .eq('role', 'assistant')
          .gte('created_at', dupCutoff)
          .order('created_at', { ascending: false })
          .limit(1)
        if (lastOut?.[0]?.content && lastOut[0].content === welcomeMsg) {
          suppressedDuplicate = true
          console.warn('[outbound_suppressed_duplicate]', JSON.stringify({
            phone: msgInfo.phone, touch: leadTouchNumber, action: leadTouchAction,
          }))
        }
      } catch (_e) { /* fail-open: melhor mandar do que calar por erro de leitura */ }

      // Envia a mensagem de boas-vindas pro lead via Evolution API.
      // Sem isso, a mensagem fica só no histórico interno e o usuário recebe silêncio.
      if (!suppressedDuplicate) {
        try {
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: welcomeMsg, kind: 'final_receipt', messageId: messageId })
        } catch (e) {
          console.error('❌ Failed to send welcome to unregistered lead:', e)
        }
      }

      const userContent = msgInfo.text || `[${msgInfo.type}]`
       await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, userContent, suppressedDuplicate ? '[suppressed_duplicate_outbound]' : welcomeMsg, msgInfo.type === 'text' ? null : msgInfo.type, { status: phoneUser.status === 'inactive_plan' ? 'blocked_inactive_plan' : 'phone_not_found', inactive_reason: phoneUser.inactiveReason || null, lead_intent: leadIntent, lead_message_intent: leadMsgIntent, lead_ai_used: leadAiUsed, lead_message_count: leadMessageCount, is_likely_bot: isLikelyBotFlag, free_chat_source: freeChatSource, free_chat_error: freeChatReason || null, lead_touch: leadTouchNumber, lead_touch_action: leadTouchAction, suppressed_duplicate: suppressedDuplicate }, messageId || undefined)

      await supabase.from('webhooks_log').insert({
        api_key_id: keyData.id, organization_id: keyData.organization_id,
        status_code: 200, ip_address: ip,
        payload: { phone: msgInfo.phone, type: msgInfo.type, blocked_reason: phoneUser.status, is_likely_bot: isLikelyBotFlag },
      })

      return new Response(JSON.stringify({
        success: true, action: 'blocked', blocked_reason: phoneUser.status,
        reply_message: welcomeMsg, transaction_id: null,
      }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // 2.4. Permissão de IA (Apple 5.1.1(i)/5.1.2(i)): mensagens do WhatsApp
    // passam pela IA, então exigem o mesmo consentimento do app. Sem
    // consentimento gravado, NADA vai para o AI Gateway: respondemos uma
    // mensagem curta explicando o que é enviado e para quem, com o link
    // para autorizar. Aviso no máximo 1x a cada 7 dias (dedup por metadata).
    if (phoneUser.userId) {
      // Portão único (`_shared/aiConsent.ts`): sem consentimento gravado, a
      // resposta não-nula sinaliza bloqueio — aqui ela NÃO é devolvida ao
      // caller (o webhook precisa de 200), só decide o ramo.
      const consentDeny = await assertAiConsent(supabase, phoneUser.userId, corsHeaders)
      if (consentDeny) {
        typing.stop()
        // Resposta ao pedido de permissão, lida SEM IA (`consentReply.ts`): a
        // mensagem inteira é um "1"/"sim" (ou "não") e existe pedido recente
        // gravado, com a informação de quem processa. O banco confere o número
        // confirmado e aplica o piso do teste na mesma transação.
        const consentReply = parseConsentReply(msgInfo.type, msgInfo.text)
        // Número não confirmado: o banco recusa o aceite, então a conversa
        // nunca pede um "1" que não vai valer (18/12/2026).
        const { data: consentProfile } = await supabase.from('profiles').select('ai_consent_declined_at, phone_verified_at').eq('user_id', phoneUser.userId).maybeSingle()
        let phoneUnverified = !!consentProfile && !consentProfile.phone_verified_at
        const askedVersion = await recentConsentAskVersion(supabase, phoneUser.userId)
        let consentReplyFailed = false
        if (consentReply) {
          if (askedVersion) {
            const { data: decision, error: decisionError } = await supabase.rpc('record_ai_consent_from_whatsapp', {
              p_user_id: phoneUser.userId,
              p_decision: consentReply === 'grant' ? 'granted' : 'declined',
              p_message_id: messageId || null,
              p_notice_version: askedVersion,
            })
            if (decisionError) console.error('[ai_consent_reply] falha ao gravar', decisionError)
            if (!decisionError && decision?.ok === true) {
              let replyText: string | null = null
              let replyStatus = 'ai_consent_granted'
              if (consentReply === 'grant') {
                let released = 0
                try {
                  const releaseResponse = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/whatsapp-consent-release`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}` },
                    body: JSON.stringify({ user_id: phoneUser.userId }),
                  })
                  const releaseBody = await releaseResponse.json().catch(() => ({}))
                  released = typeof releaseBody?.released === 'number' ? releaseBody.released : 0
                } catch (error) { console.error('[ai_consent_reply_release]', error) }
                // Com guardadas, a liberação já agradece e avisa que está lendo.
                if (released === 0) replyText = aiConsentGrantedNotice(phoneUser.userName || msgInfo.senderName, decision.trial_floor_applied === true)
              } else {
                replyText = aiConsentDeclinedInChatNotice()
                replyStatus = 'ai_consent_declined_in_chat'
              }
              if (replyText) await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: replyText, kind: 'final_receipt', messageId: messageId })
              await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', replyText || '[ai_consent_released]', null, { status: replyStatus, notice_version: askedVersion }, messageId || undefined)
              // A decisão foi gravada: o turno deu certo e fecha com ✅.
              return new Response(JSON.stringify({ success: true, turn_outcome: 'done', delivery_success: true, action: replyStatus, reply_message: replyText, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }
            if (decision?.ok === false) {
              console.warn('[ai_consent_reply_refused]', decision.reason)
              if (decision.reason === 'phone_not_verified') phoneUnverified = true
              else consentReplyFailed = true
            } else consentReplyFailed = true
          }
        }
        // Mensagem NUNCA se perde: guarda durável, lida em ordem após o aceite
        // (`whatsapp-consent-release`). Sem IA tocando no conteúdo.
        let mediaPath: string | null = null
        let mediaMime: string | null = null
        if (msgInfo.type === 'audio' || msgInfo.type === 'image') {
          try {
            if (!messageId) throw new Error('consent_media_missing_message_id')
            const uri = await downloadMedia(msgInfo)
            if (!uri) throw new Error('consent_media_download_failed')
            const saved = await storeConsentMedia(supabase, phoneUser.userId, messageId, uri)
            mediaPath = saved.path
            mediaMime = saved.mime
          } catch (error) {
            console.error('[ai_consent_hold] mídia não guardada', error)
            const { CONSENT_MEDIA_RETRY_NOTICE } = await import('../_shared/whatsapp/failureNotice.ts')
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: CONSENT_MEDIA_RETRY_NOTICE, kind: 'final_error', messageId })
            // I.40 — o histórico conta o fato, nunca "[mensagem perdida]".
            if (messageId) {
              await supabase.from('whatsapp_conversations')
                .update({ content: msgInfo.type === 'audio' ? '(áudio não guardado)' : '(imagem não guardada)' })
                .eq('message_id', messageId).eq('content', '__processing__')
                .then(() => {}, () => {})
            }
            return new Response(JSON.stringify({ success: false, error: 'consent_media_not_saved', retryable: true }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
        }
        // Resposta ao pedido ("1", "sim", "não") NUNCA entra na guarda: não é
        // conteúdo para a IA ler depois, e guardada viraria vários "1" soltos
        // processados como mensagem quando a pessoa liberasse.
        const { error: holdErr } = consentReply ? { error: null } : await supabase.from('whatsapp_consent_holds').upsert({
          user_id: phoneUser.userId,
          organization_id: phoneUser.orgId || null,
          phone: msgInfo.phone,
          instance_name: msgInfo.instance || null,
          message_id: messageId || null,
          message_type: msgInfo.type,
          text_content: msgInfo.text || null,
          media_url: msgInfo.mediaUrl || null,
          media_path: mediaPath,
          media_mime: mediaMime,
          sender_name: msgInfo.senderName || null,
          raw_payload: body,
          api_key_id: keyData.id,
          queue_organization_id: keyData.organization_id,
        }, { onConflict: 'phone,message_id', ignoreDuplicates: true })
        if (holdErr) {
          console.error('[ai_consent_hold] falha ao guardar', holdErr)
          // Falha é visível (plano mestre): nunca silêncio para quem escreveu.
          const { CONSENT_HOLD_FAILURE_NOTICE } = await import('../_shared/whatsapp/failureNotice.ts')
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: CONSENT_HOLD_FAILURE_NOTICE, kind: 'final_error', messageId })
          return new Response(JSON.stringify({ success: false, error: 'consent_hold_not_saved', retryable: true }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        // Recibo de recebimento, não de análise: só depois da gravação confirmada.
        if (messageId && msgInfo.instance) {
          try {
            const origin = new URL(Deno.env.get('EVOLUTION_API_URL') || '').origin
            const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
            if (evolutionKey && messageKey.remoteJid) {
              const receipt = await fetch(`${origin}/chat/markMessageAsRead/${encodeURIComponent(msgInfo.instance)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
                body: JSON.stringify({ readMessages: [{ remoteJid: messageKey.remoteJid, fromMe: false, id: messageId }] }),
                signal: AbortSignal.timeout(3000),
              })
              if (!receipt.ok) console.warn('[ai_consent_hold_receipt]', receipt.status)
            }
          } catch (error) { console.warn('[ai_consent_hold_receipt]', error) }
        }

        // Cadência: aviso completo 1x/24h; lembrete curto 1x/6h; senão só guarda.
        const dayCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const { data: recentConsentNotice } = await supabase
          .from('whatsapp_conversations')
          .select('created_at, metadata')
          .eq('phone', msgInfo.phone)
          .eq('organization_id', phoneUser.orgId)
          .eq('role', 'assistant')
          .gte('created_at', dayCutoff)
          .order('created_at', { ascending: false })
          .limit(20)
        // I.41 — quem recusou recebe a fala que explica a escolha dele, não o pedido genérico.
        const declinedConsent = !!consentProfile?.ai_consent_declined_at
        const notices = (recentConsentNotice || []).filter((r: any) => ['ai_consent_required', 'ai_consent_held', 'ai_consent_declined', 'ai_consent_declined_held', 'ai_consent_unverified', 'ai_consent_unverified_reply', 'ai_consent_reply_retry'].includes(r.metadata?.status))
        let sentFull = notices.some((r: any) => r.metadata?.status === 'ai_consent_required')
        if (declinedConsent && !phoneUnverified) {
          // Fala completa da recusa: 1x por janela do pedido (durável). Sem
          // pedido válido gravado, a fala completa volta — a curta diz
          // "responda *1*" e só pode sair quando esse "1" vai valer.
          const claimed = await claimNotice(supabase, { organization_id: phoneUser.orgId ?? '', phone: msgInfo.phone, key: 'consent_declined', ttlSeconds: CONSENT_DECLINED_NOTICE_TTL_SECONDS, scope: 'phone' })
          sentFull = !!askedVersion && !claimed
        }
        // Quem respondeu "1" sem pedido válido recebe o pedido completo, para o próximo "1" valer.
        if (consentReply && !askedVersion) sentFull = false
        const sixH = Date.now() - 6 * 60 * 60 * 1000
        const sentRecent = notices.some((r: any) => new Date(r.created_at).getTime() >= sixH)
        let consentMsg: string | null = null
        let status = 'ai_consent_required'
        // Resposta automática de outro sistema: guardada, mas recebe no
        // máximo UMA fala neutra por 24h — nunca o aviso de autorização.
        const { detectLikelyBot } = await import('../_shared/whatsapp/botDetector.ts')
        if (detectLikelyBot(msgInfo.text || '').is_likely_bot) {
          const { BOT_HOLD_NEUTRAL_REPLY } = await import('../_shared/whatsapp/leadNurture.ts')
          const botReplied = (recentConsentNotice || []).some((r: any) => r.metadata?.status === 'ai_consent_bot')
          if (!botReplied) { consentMsg = BOT_HOLD_NEUTRAL_REPLY; status = 'ai_consent_bot' }
        } else if (phoneUnverified) {
          const heldKind = msgInfo.type === 'audio' || msgInfo.type === 'image' ? msgInfo.type : 'text'
          const toldToday = notices.some((r: any) => r.metadata?.status === 'ai_consent_unverified')
          // No máximo duas respostas curtas por dia: insistência não vira laço.
          const repliedToday = notices.filter((r: any) => r.metadata?.status === 'ai_consent_unverified_reply').length
          if (consentReply) { if (repliedToday < 2) { consentMsg = aiConsentUnverifiedReplyNotice(consentReply); status = 'ai_consent_unverified_reply' } }
          else if (!toldToday) { consentMsg = aiConsentUnverifiedPhoneNotice(phoneUser.userName || msgInfo.senderName, heldKind); status = 'ai_consent_unverified' }
        } else if (consentReplyFailed) {
          consentMsg = aiConsentReplyRetryNotice(); status = 'ai_consent_reply_retry'
        } else if (declinedConsent) {
          if (!sentFull) { consentMsg = aiConsentDeclinedNotice(phoneUser.userName || msgInfo.senderName); status = 'ai_consent_declined' }
          else if (!sentRecent) { consentMsg = aiConsentDeclinedHeldNotice(); status = 'ai_consent_declined_held' }
        } else if (!sentFull) consentMsg = aiConsentRequestNotice(phoneUser.userName || msgInfo.senderName, msgInfo.type === 'audio' || msgInfo.type === 'image' ? msgInfo.type : 'text')
        else if (!sentRecent) { consentMsg = msgInfo.type === 'audio' ? aiConsentAudioHeldNotice() : aiConsentHeldNotice(); status = 'ai_consent_held' }
        // `action` é o que a liberação lê na fila (`enqueue_whatsapp_consent_holds`):
        // resposta ao pedido leva um nome que ela NUNCA reabre (um "1" solto não
        // vira mensagem para a IA); mensagem guardada de número não confirmado
        // leva o nome que ela reabre, para ser lida depois do aceite.
        const queueAction = (s: string) => consentReply ? 'ai_consent_reply_unresolved' : s === 'ai_consent_unverified' ? 'ai_consent_held' : s
        if (!consentMsg) {
          console.log(`📥 Consentimento pendente — mensagem guardada sem novo aviso (${msgInfo.phone})`)
          // Nada foi lido: a fila só tira o ⏳ (sem ✅). `action` segue o mesmo, a liberação relê depois.
          return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: queueAction('ai_consent_held_silent'), transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: consentMsg, kind: 'final_error', messageId: messageId })
        // Só o pedido completo (que diz quem processa) habilita o "1" na conversa.
        if (status === 'ai_consent_required' || status === 'ai_consent_declined') await markConsentAsked(supabase, phoneUser.userId, CONSENT_NOTICE_VERSION.request)
        // O aviso de número não confirmado também diz quem processa: o "1" vale assim que confirmar.
        if (status === 'ai_consent_unverified') await markConsentAsked(supabase, phoneUser.userId, CONSENT_NOTICE_VERSION.unverified)
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || `[${msgInfo.type}]`, consentMsg, msgInfo.type === 'text' ? null : msgInfo.type, { status }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: queueAction(status), reply_message: consentMsg, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
      // Rede de segurança: aceite dado mas guardadas ainda presas → libera.
      const { count: pendingHolds } = await supabase
        .from('whatsapp_consent_holds')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', phoneUser.userId)
        .is('released_at', null)
      if ((pendingHolds ?? 0) > 0) {
        await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/whatsapp-consent-release`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}` },
          body: JSON.stringify({ user_id: phoneUser.userId }),
        }).catch((error) => console.error('[consent_release_retry]', error))
      }
    }

    // 2.5. Rate-limit per phone (5 msgs / 60s window) — smart: only warn once
    const RATE_LIMIT_WINDOW_SECONDS = 60
    const RATE_LIMIT_MAX_MESSAGES = 5
    const rateCutoff = new Date(Date.now() - RATE_LIMIT_WINDOW_SECONDS * 1000).toISOString()
    const { count: recentMsgCount } = await supabase
      .from('whatsapp_conversations')
      .select('id', { count: 'exact', head: true })
      .eq('phone', msgInfo.phone)
      .eq('organization_id', phoneUser.orgId)
      .eq('role', 'user')
      .gte('created_at', rateCutoff)

    if ((recentMsgCount ?? 0) >= RATE_LIMIT_MAX_MESSAGES) {
      typing.stop()

      // Check if we already sent a rate limit warning recently — if so, stay silent
      const { data: recentRateLimitWarning } = await supabase
        .from('whatsapp_conversations')
        .select('id')
        .eq('phone', msgInfo.phone)
        .eq('organization_id', phoneUser.orgId)
        .eq('role', 'assistant')
        .gte('created_at', rateCutoff)
        .containedBy('metadata', { status: 'rate_limited' })
        .limit(1)

      // Fallback: also check via metadata->>status filter (jsonb text match)
      let alreadyWarned = (recentRateLimitWarning && recentRateLimitWarning.length > 0)
      if (!alreadyWarned) {
        const { data: recentRateLimitAlt } = await supabase
          .from('whatsapp_conversations')
          .select('id, metadata')
          .eq('phone', msgInfo.phone)
          .eq('organization_id', phoneUser.orgId)
          .eq('role', 'assistant')
          .gte('created_at', rateCutoff)
          .order('created_at', { ascending: false })
          .limit(3)
        alreadyWarned = (recentRateLimitAlt || []).some((r: any) => r.metadata?.status === 'rate_limited')
      }

      if (alreadyWarned) {
        console.log(`🔇 Rate limit hit but already warned recently — silent skip for ${msgInfo.phone}`)
        return new Response(JSON.stringify({ success: true, action: 'rate_limited_silent', transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      const userName = phoneUser.userName || msgInfo.senderName || ''
      const rateLimitMsg = userName
        ? `${userName}, recebi várias mensagens em sequência. Estou processando — aguarda alguns segundos antes de enviar a próxima.`
        : 'Recebi várias mensagens em sequência. Estou processando — aguarda alguns segundos antes de enviar a próxima.'
      await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: rateLimitMsg, kind: 'final_error', messageId: messageId })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || `[${msgInfo.type}]`, rateLimitMsg, msgInfo.type === 'text' ? null : msgInfo.type, { status: 'rate_limited' }, messageId || undefined)
      return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'rate_limited', reply_message: rateLimitMsg, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // 3. Check plan usage limits
    const { data: planLimitsData } = await supabase.from('plan_limits').select('whatsapp_limit, label').eq('plan_key', phoneUser.planStatus || 'suspended').maybeSingle()
    const waLimit = planLimitsData?.whatsapp_limit ?? 0
    const planLabel = planLimitsData?.label ?? null

    if ((phoneUser.planStatus === 'suspended') && waLimit === 0) {
      typing.stop()

      // Smart dedup: check if we already sent a plan limit warning in the last 6 hours
      const planLimitCutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
      const { data: recentPlanWarning } = await supabase
        .from('whatsapp_conversations')
        .select('id, metadata')
        .eq('phone', msgInfo.phone)
        .eq('organization_id', phoneUser.orgId)
        .eq('role', 'assistant')
        .gte('created_at', planLimitCutoff)
        .order('created_at', { ascending: false })
        .limit(5)
      const alreadyWarnedPlan = (recentPlanWarning || []).some((r: any) => r.metadata?.status === 'blocked_plan_limit')

      if (alreadyWarnedPlan) {
        console.log(`🔇 Plan limit (suspended) hit but already warned recently — silent skip for ${msgInfo.phone}`)
        return new Response(JSON.stringify({ success: true, action: 'blocked_silent', transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      const suspendName = phoneUser.userName || msgInfo.senderName || ''
      // Delegate to the unified renderAccessBlock (suspended reason) — same source of truth as the V2 gate.
       const suspendOut = await resolveBlockedAccessReply({
         supabase, phone: msgInfo.phone, organizationId: phoneUser.orgId ?? "",
         rawMessage: msgInfo.text || `[${msgInfo.type}]`, userName: suspendName,
         gate: { allowed: false, reason: 'suspended', plan_status: 'suspended' },
         traceId: crypto.randomUUID(),
         messageType: msgInfo.type === 'text' ? 'text' : msgInfo.type === 'audio' ? 'audio' : 'image',
         mediaDataUri: await blockedMediaDataUri(msgInfo),
       })
      const blockMsg = suspendOut.text
       console.log(`🔒 Plan limit suspended | Phone: ${msgInfo.phone} | Source: ${suspendOut.source}${suspendOut.error ? `(${suspendOut.error})` : ''}`)
      await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: blockMsg, kind: 'final_error', messageId: messageId })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || `[${msgInfo.type}]`, blockMsg, msgInfo.type === 'text' ? null : msgInfo.type, { status: 'blocked_plan_limit' }, messageId || undefined)
      return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'blocked', blocked_reason: 'plan_limit', reply_message: blockMsg, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // NOTE: Usage counting (increment_usage) moved AFTER all PRE-AI GUARDs
    // to avoid counting deterministic responses (thanks, help, greetings, etc.)

    // 4. Arm interim timer (suppress for stale queue jobs > 2 min old, or confirmative text+image)
    const isStaleQueueJob = isQueueJob && body.created_at && (Date.now() - new Date(body.created_at).getTime() > 120_000)
    const CONFIRMATIVE_KEYWORDS = ['criada', 'criei', 'pronto', 'feito', 'feita', 'tá criado', 'está criada', 'ta criado', 'esta criada', 'tá criada', 'ta criada', 'olha', 'olha aqui', 'olha ai', 'pronta', 'criado']
    const preTimerText = (msgInfo.text || '').trim().toLowerCase()
    const isConfirmativeWithImage = msgInfo.type === 'image' && preTimerText.length > 0 && preTimerText.length < 60 && CONFIRMATIVE_KEYWORDS.some(k => preTimerText.includes(k))
    const isLikelyConfirmation = msgInfo.type === 'text' && 
      (msgInfo.text || '').trim().split(/\s+/).length <= 2 &&
      (msgInfo.text || '').trim().length <= 15
    if (isStaleQueueJob) {
      console.log('⏱️ Skipping interim timer for stale queue job')
      interimTimer = { cancel: () => {}, wasFired: () => false }
    } else if ((body as any)?.burst_more_pending === true || (body as any)?.burst_continuation === true) {
      // I.60 — rajada: a espera é dita UMA vez (aviso da 1ª mídia retida) e o fim vira resumo.
      console.log('⏱️ Skipping interim timer inside media burst')
      interimTimer = { cancel: () => {}, wasFired: () => false }
    } else if (isConfirmativeWithImage) {
      console.log('⏱️ Skipping interim timer for confirmative text + image (not a receipt)')
      interimTimer = { cancel: () => {}, wasFired: () => false }
    } else if (isLikelyConfirmation) {
      console.log('⏱️ Skipping interim timer for short confirmation message')
      interimTimer = { cancel: () => {}, wasFired: () => false }
    } else {
      // Fix 43.11 — debounce dinâmico. Áudio puro (sem caption + sem outra mensagem
      // recente do mesmo phone) tem follow-up improvável; encurtar pra 800ms ganha
      // ~1,7s de latência percebida no caso comum (registro por voz).
      // Mantém 2500ms quando há caption ou pra texto/imagem (padrão de "manda foto, depois explica").
      // Fix 56.10: texto puro raramente leva >5s; subir threshold reduz "Estou analisando…"
      // disparando em todo turno conversacional. Áudio sem caption mantém 800ms (transcrição
      // demora). Imagem/áudio com caption: 2500ms. Texto: 5000ms.
      const hasCaption = !!(msgInfo.text && msgInfo.text.trim().length > 0)
      // PR-3: audio sem caption sobe pra 4000ms (default) — turnos curtos (<4s)
      // cancelam o interim antes de disparar e o usuário vê 1 mensagem só (recibo).
      // Turnos longos continuam vendo o "Recebi seu áudio…". Override via
      // `AXIA_INTERIM_AUDIO_DELAY_MS` (0 = comportamento antigo de 800ms).
      const audioDelayEnv = flagNumber('AXIA_INTERIM_AUDIO_DELAY_MS')
      const audioDelay = Number.isFinite(audioDelayEnv) && audioDelayEnv > 0 ? audioDelayEnv : 8000
      const debounceMs = (msgInfo.type === 'audio' && !hasCaption)
        ? audioDelay
        : 8000
      interimTimer = createInterimTimer(msgInfo.instance || '', remoteJid, msgInfo.type, debounceMs, messageId, supabase)
    }

    // 5. Load conversation history
    const history = await loadConversationHistory(supabase, msgInfo.phone, phoneUser.orgId)
    console.log(`📚 Loaded ${history.length} previous messages for context`)

    // ─── ESTADO RESIDUAL DE LOTE ────────────────────────────────────────────
    // Nada é commitado antes da IA. Um rascunho de lote antigo é apenas
    // encerrado: o turno atual é soberano e será resolvido numa única passada.
    if (msgInfo.type === 'text' && phoneUser.orgId && msgInfo.text) {
      try {
        const pendingState = await readState(supabase, msgInfo.phone)
        if (coerceBatchDraft(pendingState?.menu_payload?.batch_draft)) {
          await clearState(supabase, msgInfo.phone)
          console.info('[batch_draft_discarded_before_ai]', JSON.stringify({ phone: msgInfo.phone }))
        }
      } catch (e) {
        console.warn('[batch_draft_discard_failed]', String((e as Error)?.message ?? e))
      }
    }

    // ─── 🌊 PIPELINE V2 (Onda 2) — atrás de feature flag ─────────────────────
    // Intercepta saudação/help/thanks/gate em tempo real ANTES da IA legacy.
    // Se v2 não souber tratar (ex: "150 lazer"), retorna passthrough=true e o
    // fluxo legacy continua. Falha-segura: qualquer erro cai no legacy.
    //
    // ⚠️ MÍDIA NÃO PASSA AQUI: imagem e áudio têm um caminho dedicado mais
    // adiante (~L7890) que baixa a mídia primeiro e só então chama o V2 com
    // `media_data_uri` preenchido. Permitir mídia neste bloco causava o bug
    // crítico onde "[image]" virava intent genérica de query (menu "Quer ver
    // seus gastos?") porque o multimodal nunca era executado. Veja log
    // `media_wrong_entry_prevented` se algo tentar furar essa fronteira.
    //
    // ⚠️ EXCEÇÃO: se o interceptor está aguardando texto livre (ex: usuário
    // está digitando o nome de uma nova categoria/subcategoria, novo valor ou
    // nova descrição), o V2 NÃO pode rodar — ele classificaria a entrada
    // como query/saudação e sequestraria o turno. Nesses estados, o
    // interceptor tem prioridade absoluta.
    if (msgInfo.type === 'audio' || msgInfo.type === 'image') {
      // Auditoria explícita: prova nos logs que mídia foi roteada para o
      // caminho correto (download → multimodal → V2) e nunca pelo atalho
      // textual. Se esse log sumir, sabemos que alguém reabriu a porta.
      console.info('[media_wrong_entry_prevented]', JSON.stringify({
        phone: msgInfo.phone,
        type: msgInfo.type,
        reason: 'media_must_use_dedicated_download_block',
      }))
    }
    // ── EDIÇÃO DE MENSAGEM (protocolMessage) ────────────────────────────────
    // Não existe classificador nem executor paralelo para edição nativa. O
    // texto corrigido segue para a MESMA passada única; a âncora durável
    // (`source_message_id`) é entregue ao modelo pelo ContextEnvelope.
    if (msgInfo.type === 'text' && msgInfo.editedMessageId && phoneUser.orgId) {
      console.info('[message_edit_routed_to_unified]', JSON.stringify({
        phone: msgInfo.phone,
        edited_message_id: msgInfo.editedMessageId,
      }))
    }
    // Texto sem conteúdo extraível (envelope opaco, corpo vazio) NUNCA cai no
    // monólito legado — era ele que respondia "Olá Alex!" para uma edição.
    if (msgInfo.type === 'text' && !String(msgInfo.text ?? '').trim()) {
      console.warn('[empty_text_not_delegated_to_legacy]', JSON.stringify({
        phone: msgInfo.phone,
        edited_message_id: msgInfo.editedMessageId ?? null,
      }))
      interimTimer?.cancel()
      typing?.stop()
      return new Response(JSON.stringify({ success: true, action: 'ignored', reason: 'empty_text_payload' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })

    }
    if (msgInfo.type === 'text' && !!msgInfo.text) {

      try {
        // Virada unificada: não existe seleção de interpretador por flag nem
        // estado de submenu capaz de sequestrar o turno antes da IA.
        const v3Enabled = true
        if (v3Enabled) {

          // Fix null_ratio — pré-aloca trace_id ANTES de chamar o pipeline e
          // expõe via globalThis. Sem isso, sendTextMessageDetailed (chamado
          // DENTRO do render) lê __currentTraceId=null e o mark de
          // evolution.send_text.response vira no-op → latency_evolution_send_ms
          // ficava 100% NULL em ai_cost_turns.
          const preTraceId = crypto.randomUUID()
          ;(globalThis as any).__currentTraceId = preTraceId
          {
            __turnMark('pre_pipeline', { path: 'text', phone: msgInfo.phone })
            const v3Result = await runUnifiedPipeline({
              supabase,
              phone: msgInfo.phone,
              message_type: 'text',
              raw_message: msgInfo.text,
              message_text: msgInfo.text,
              trace_id: preTraceId,
              organization_id: phoneUser.orgId || undefined,
              user_id: phoneUser.userId || undefined,
              workspaces: phoneUser.workspaces,
              user_name: phoneUser.userName || msgInfo.senderName || null,
              raw_payload: body,
              org_type: phoneUser.orgType,
              is_org_owner: phoneUser.isOrgOwner,
              inbound_message_id: messageId,
              quoted_text: msgInfo.quotedText ?? null,
              quoted_stanza_id: msgInfo.quotedStanzaId ?? null,
              quoted_from_me: msgInfo.quotedFromMe ?? false,
              // Edição nativa do WhatsApp: o id aponta a mensagem ORIGINAL.
              // Sem isso o pipeline tratava a correção como texto novo.
              edited_message_id: msgInfo.editedMessageId ?? null,
              on_ai_failure: buildAiFailureCallback({
                instance: msgInfo.instance || '',
                phone: msgInfo.phone,
                messageId: messageId,
              }),
              whatsapp_limit: waLimit,
            })
            if (v3Result.retryable) {
              interimTimer.cancel()
              typing.stop()
              return new Response(JSON.stringify({
                success: false,
                processing_success: false,
                retryable: true,
                error: v3Result.short_circuit_stage,
                trace_id: v3Result.trace_id,
                pipeline: 'unified',
              }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }
            __turnMark('post_pipeline', { trace_id: v3Result.trace_id, stage: v3Result.short_circuit_stage, passthrough: v3Result.passthrough, path: 'text' })
            // Onda Zero — propaga trace_id pro sendTextMessage/mark() capturarem
            // latência da Evolution na coluna ai_cost_turns.latency_evolution_send_ms.
            ;(globalThis as any).__currentTraceId = v3Result.trace_id ?? null
            try {
              const { mark } = await import('../_shared/observability/mark.ts')
              mark({ trace_id: v3Result.trace_id ?? null } as any, 'boot.detect', { cold_boot: __coldBoot })
            } catch { /* noop */ }
            console.log(`🚀 v3 trace=${v3Result.trace_id} stage=${v3Result.short_circuit_stage || 'none'} passthrough=${v3Result.passthrough}`)
            // Telemetria: marca no whatsapp_traces se o interim "tô analisando" foi enviado.
            // Sem isso não dá pra responder "em X% dos turnos >10s o interim falhou".
            if (v3Result.trace_id) {
              supabase.from('whatsapp_traces')
                .update({ interim_fired: interimTimer.wasFired() })
                .eq('trace_id', v3Result.trace_id)
                .then(() => {}, () => {})
            }
            if (!v3Result.passthrough && v3Result.reply_text) {
              interimTimer.cancel()
              typing.stop()
              const __preSendT0 = Date.now()
              try {
                const { mark: __mk } = await import('../_shared/observability/mark.ts')
                __mk({ trace_id: v3Result.trace_id ?? null } as any, 'pre_render_gap', { latency_ms: 0, note: 'v3_text_pre_deliver' })
              } catch { /* noop */ }
              const delivery = await deliverReplyWithFallback({
                instance: msgInfo.instance || '',
                phone: msgInfo.phone,
                primaryReply: v3Result.reply_text,
                fallbackReply: null,
                turnKey: messageId || v3Result.trace_id || null,
                quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)),
                skipContentDedup: Boolean((body as any)?.force_dedup_bypass) || Boolean(v3Result.short_circuit_stage?.startsWith('atomic_commit_success')),
              })
              try {
                const { mark: __mk } = await import('../_shared/observability/mark.ts')
                __mk({ trace_id: v3Result.trace_id ?? null } as any, 'post_render_before_send', {
                  latency_ms: Date.now() - __preSendT0,
                  delivered: delivery.delivered,
                  used_fallback: delivery.usedFallback,
                })
              } catch { /* noop */ }

              // PR-2: se o V3 emitiu pending_clarification (ex.: smalltalk-leak,
              // PR-3 expandirá), promove pra metadata da mensagem assistant pra
              // que o próximo turno tenha contexto. Espelho do v2_short_circuit.
              const v3PendingClarif = v3Result.pending_clarification_to_persist
              const mergedMessageIds = Array.from(new Set([
                ...(Array.isArray((body as any)?.merged_message_ids) ? (body as any).merged_message_ids : []),
                ...(Array.isArray((body as any)?.turn_inputs)
                  ? (body as any).turn_inputs.map((ti: any) => ti?.message_id).filter(Boolean)
                  : []),
              ].filter((id): id is string => typeof id === 'string' && !!id && id !== messageId)))
              const inboundReactionMeta: Record<string, unknown> = {
                ...(messageId ? { inbound_message_id: messageId, outbound_quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)) } : {}),
                inbound_from_me: Boolean(msgInfo.fromMe),
                ...(mergedMessageIds.length ? { merged_message_ids: mergedMessageIds } : {}),
              }
              const v3MetadataRecord: Record<string, unknown> = v3PendingClarif
                ? {
                    action: 'ask_clarification',
                    v3_origin_action: 'v3_short_circuit',
                    pipeline: 'v3',
                    trace_id: v3Result.trace_id,
                    stage: v3Result.short_circuit_stage,
                    message_type: 'text',
                    delivery_success: delivery.delivered,
                    fallback_sent: delivery.usedFallback,
                    delivery_error: delivery.delivered ? null : (delivery.failureReason ?? 'unknown'),
                    instance: msgInfo.instance || null,
                    pending_clarification: v3PendingClarif,
                    pending_transaction: v3PendingClarif.pending_transaction ?? null,
                    ...inboundReactionMeta,
                    ...(v3Result.metadata as Record<string, unknown>),
                  }
                : {
                    action: 'v3_short_circuit',
                    pipeline: 'v3',
                    trace_id: v3Result.trace_id,
                    stage: v3Result.short_circuit_stage,
                    message_type: 'text',
                    delivery_success: delivery.delivered,
                    fallback_sent: delivery.usedFallback,
                    delivery_error: delivery.delivered ? null : (delivery.failureReason ?? 'unknown'),
                    instance: msgInfo.instance || null,
                    ...inboundReactionMeta,
                    ...(v3Result.metadata as Record<string, unknown>),
                  }
              await saveConversation(
                supabase,
                msgInfo.phone,
                phoneUser.orgId,
                msgInfo.text || '',
                delivery.deliveredText,
                null,
                v3MetadataRecord,
                messageId || undefined,
                delivery.delivered,
              )
              const separateDelivered = await deliverAndRecordSeparateNotices({
                supabase,
                instance: msgInfo.instance || '',
                phone: msgInfo.phone,
                organizationId: phoneUser.orgId,
                primaryDelivered: delivery.delivered,
                primaryReply: delivery.deliveredText,
                notices: v3Result.separate_notices,
                traceId: v3Result.trace_id,
                stage: v3Result.short_circuit_stage,
                messageType: 'text',
              })
              return new Response(JSON.stringify({
                ...buildProcessingResponse({
                  action: 'v3_short_circuit',
                  pipeline: 'v3',
                  trace_id: v3Result.trace_id,
                  stage: v3Result.short_circuit_stage,
                  reply_message: delivery.deliveredText,
                  delivery,
                  processing_success: !v3Result.retryable,
                }),
                ...(separateDelivered.length ? { separate_notices: separateDelivered } : {}),
              }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }
            // O pipeline unificado é terminal: passthrough nunca abre outro
            // interpretador. Falha honesta preserva o turno sem mutação.
            if (v3Result.passthrough) {
              interimTimer.cancel()
              typing.stop()
              const honestText = HONEST_FAILURE_NOTICE
              await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: honestText, kind: 'final_error', messageId })
              await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', honestText, null, {
                action: 'unified_terminal_failure', pipeline: 'unified', trace_id: v3Result.trace_id,
              }, messageId || undefined)
              return new Response(JSON.stringify({ success: true, action: 'unified_terminal_failure', pipeline: 'unified', trace_id: v3Result.trace_id, reply_message: honestText, turn_outcome: 'failed' }), {
                status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              })
            }
            // Sem fala e sem passthrough: o pipeline decidiu (dedup, replay já
            // enfileirado, envio já feito por dentro). Terminal — NUNCA cai no
            // interceptor legado. Atualiza o placeholder '__processing__' e
            // sinaliza delivery_success para o queue-worker fechar o ⏳ em ✅.
            interimTimer.cancel()
            typing.stop()
            if (messageId) {
              await supabase.from('whatsapp_conversations')
                .update({ content: msgInfo.text || '', organization_id: phoneUser.orgId })
                .eq('message_id', messageId)
                .eq('role', 'user')
                .eq('content', '__processing__')
                .then(() => {}, () => {})
            }
            console.warn('[unified_terminal_no_reply]', JSON.stringify({ trace_id: v3Result.trace_id, stage: v3Result.short_circuit_stage }))
            return new Response(JSON.stringify({
              success: true,
              processing_success: true,
              delivery_success: true,
              action: 'unified_terminal_no_reply',
              pipeline: 'unified',
              trace_id: v3Result.trace_id,
              stage: v3Result.short_circuit_stage,
            }), {
              status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }
          // Rota V2 de texto REMOVIDA (higienização NLP-first, 08/08/2026).

        }
      } catch (e) {
        // O pipeline unificado é terminal também em exceção. Reabrir o agente
        // legado aqui criava um segundo cérebro justamente quando o contrato
        // novo falhava, permitindo interpretação e gravação divergentes.
        console.error('[unified_text_pipeline_failed_terminal]', (e as Error).message)
        interimTimer.cancel()
        typing.stop()
        const honestText = HONEST_FAILURE_NOTICE
        await sendOnceOutbound({
          instance: msgInfo.instance || '',
          phone: msgInfo.phone,
          text: honestText,
          kind: 'final_error',
          messageId,
        })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', honestText, null, {
          action: 'unified_terminal_exception',
          pipeline: 'unified',
          error: (e as Error).message,
        }, messageId || undefined)
        return new Response(JSON.stringify({
          success: true,
          action: 'unified_terminal_exception',
          pipeline: 'unified',
          reply_message: honestText,
          turn_outcome: 'failed',
        }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
    }

    // ─── INTERCEPTOR NUMÉRICO (padrão Nubank): comandos [1][2][3][4]/[1.1]/[S][N]/[A-E]/desfaz ───
    if (msgInfo.type === 'text' && phoneUser.orgId && msgInfo.text) {
      try {
        const intercept = await handleNumericCommand(supabase, msgInfo.phone, msgInfo.text, phoneUser.orgId)
        if (intercept.handled && intercept.action === 'batch_confirm_commit') {
          interimTimer.cancel()
          typing.stop()
          const state = await readState(supabase, msgInfo.phone)
          const draft = coerceBatchDraft(intercept.payload?.batch_draft || state?.menu_payload?.batch_draft)
          if (!draft || !phoneUser.userId) {
            const expiredReply = 'Esse lote expirou. Me manda de novo que eu reconstruo a prévia.'
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: expiredReply, kind: 'final_error', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text, expiredReply, null, { action: 'batch_confirm_expired' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'batch_confirm_expired', reply_message: expiredReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }

          const committed = await commitBatchDraftReview({
            supabase,
            draft,
            orgId: phoneUser.orgId,
            userId: phoneUser.userId,
            orgType: phoneUser.orgType,
            isOrgOwner: phoneUser.isOrgOwner,
            phone: msgInfo.phone,
            rawMessage: msgInfo.text || null,
          })

          const reply = committed.reply || getRandomError('db_error')
          await finalizeCommittedBatch({
            supabase,
            instance: msgInfo.instance || '',
            phone: msgInfo.phone,
            organizationId: phoneUser.orgId,
            inboundText: msgInfo.text,
            reply,
            committed,
            action: committed.ok ? 'batch_confirm_commit' : 'batch_confirm_failed',
            messageId: messageId || undefined,
          })
          return new Response(JSON.stringify({ success: true, action: committed.ok ? 'batch_confirm_commit' : 'batch_confirm_failed', reply_message: reply, transaction_id: committed.lastEntry?.id || null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        if (intercept.handled && intercept.reply) {
          interimTimer.cancel()
          typing.stop()
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: intercept.reply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text, intercept.reply, null, { action: intercept.action || 'numeric_command' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: intercept.action || 'numeric_command', reply_message: intercept.reply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
      } catch (e) {
        console.error('[interceptor] error:', (e as Error).message)
      }
    }

    // ─── GUARD RAIL PRÉ-IA: interceptar confirmações, negações, saudações, emojis, sociais ───
    // [Bug J] '1' = confirmar, '2' = negar, '3' = mostrar original (tratado abaixo)
    const CONFIRMATION_WORDS = ['correto', 'ok', 'sim', 'isso', 'isso mesmo', 'confere', 'certo', 'confirmo', 'pode ser', 'tá certo', 'está certo', 'exato', 'perfeito', 'isso aí', 'certinho', 'positivo', '1', '1️⃣']
    const NEGATION_WORDS = ['não', 'nao', 'errado', 'errou', 'tá errado', 'está errado', 'não foi isso', 'nao foi isso', 'cancela', 'desfaz', 'desfazer', 'anula', 'apaga', 'remove', 'não era isso', 'nao era isso', '2', '2️⃣']
    // NOTE: Greetings/conversational messages ("oi", "blz?", "voltei", "tudo bem?", "o que você faz?")
    // are NOT intercepted here anymore — they flow into the AI, which receives a hardened
    // <USER_CONTEXT> + <AXIA_RECEPTION_RULES> block (built in `buildAxiaReceptionContext`)
    // so it always responds with the personalized Axia onboarding/return template, never with
    // a generic "Como posso te ajudar?". This covers ANY phrasing the regex would miss.
    // Interest phrases that indicate first-time curiosity about Axia
    const INTEREST_PHRASES = ['quero conhecer', 'quero saber', 'como funciona', 'quero testar', 'quero experimentar', 'me conta mais', 'quero usar', 'quero começar', 'gostaria de conhecer', 'interesse em conhecer', 'transformar minha gestão', 'gestão financeira', 'quero entender', 'quero contratar', 'podemos agendar', 'agendar uma conversa', 'quero uma demo', 'quero ver como']
    const THANKS_WORDS = ['obrigado', 'obrigada', 'vlw', 'valeu', 'thanks', 'obg', 'brigado', 'brigada', 'tks', 'agradecido', 'agradecida', 'muito obrigado', 'muito obrigada']
    const HELP_WORDS = ['ajuda', 'help', 'o que você faz', 'o que vc faz', 'como funciona', 'como usar', 'menu', 'comandos', 'o que posso fazer']
    const BIRTHDAY_WORDS = ['feliz aniversário', 'feliz aniversario', 'parabéns', 'parabens', 'feliz natal', 'feliz ano novo', 'boas festas', 'feliz páscoa', 'feliz pascoa']

    const normalizedText = (msgInfo.text || '').trim().toLowerCase().replace(/[!.,;?]+$/g, '')
    const isInterestMessage = msgInfo.type === 'text' && INTEREST_PHRASES.some(p => normalizedText.includes(p))
    const isShortConfirmation = msgInfo.type === 'text' && CONFIRMATION_WORDS.includes(normalizedText)
    const isShortNegation = msgInfo.type === 'text' && NEGATION_WORDS.includes(normalizedText)
    const isGreeting = false // greetings now handled by the AI with <AXIA_RECEPTION_RULES> context
    const isThanks = msgInfo.type === 'text' && THANKS_WORDS.some(w => normalizedText === w || normalizedText.startsWith(w))
    const isHelp = msgInfo.type === 'text' && HELP_WORDS.some(w => normalizedText.includes(w))
    const isBirthday = msgInfo.type === 'text' && BIRTHDAY_WORDS.some(w => normalizedText.includes(w))
    const EMOJI_CONFIRM = ['', '✅', '', '🤙', '💪', '🙏']
    const isEmojiOnly = msgInfo.type === 'text' && /^[\p{Emoji}\p{Emoji_Modifier}\p{Emoji_Component}\uFE0F\u200D\s]+$/u.test((msgInfo.text || '').trim()) && (msgInfo.text || '').trim().length <= 8
    const isEmojiConfirm = isEmojiOnly && EMOJI_CONFIRM.some(e => (msgInfo.text || '').trim().includes(e))

    // ─── SOCIAL RESPONSES (deterministic, no AI credits) ───
    if (isBirthday && msgInfo.type === 'text') {
      console.log(`🛡️ PRE-AI GUARD: Birthday/celebration "${normalizedText}" — responding deterministically`)
      interimTimer.cancel()
      typing.stop()
      const userName = phoneUser.userName || msgInfo.senderName || ''
      let socialReply = ''
      if (normalizedText.includes('aniversário') || normalizedText.includes('aniversario') || normalizedText.includes('parabéns') || normalizedText.includes('parabens')) {
        socialReply = userName ? `Muito obrigada, ${userName}!Fico feliz com o carinho! Se precisar de algo, estou aqui.` : `Muito obrigada!Fico feliz com o carinho! Se precisar de algo, estou aqui.`
      } else if (normalizedText.includes('natal')) {
        socialReply = userName ? `Feliz Natal pra você também, ${userName}!Que venha um ano novo cheio de saúde financeira!` : `Feliz Natal!Que venha um ano novo cheio de saúde financeira!`
      } else if (normalizedText.includes('ano novo')) {
        socialReply = userName ? `Feliz Ano Novo, ${userName}!Que ${new Date().getFullYear()} seja incrível para suas finanças!` : `Feliz Ano Novo!Que este ano seja incrível para suas finanças!`
      } else {
        socialReply = userName ? `Obrigada, ${userName}! 🎉 Boas festas pra você também! Se precisar, é só chamar.` : `Obrigada! 🎉 Boas festas pra você também!`
      }
      await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: socialReply, kind: 'final_receipt', messageId: messageId })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', socialReply, null, { action: 'social_response' }, messageId || undefined)
      return new Response(JSON.stringify({ success: true, action: 'social_response', reply_message: socialReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // ─── PRE-AI GUARD: Post-creation confirmation (user says "está criada", "pronto", etc.) ───
    // NOTA: 'feito'/'feita' removidos da lista — eram gatilho falso-positivo em frases financeiras
    // comuns ("foi feito em 12x", "pagamento feito"). Além disso, qualquer mensagem com sinal
    // financeiro claro (Nx, valor, cartão, parcelad…) faz bypass do guard.
    const POST_CREATION_KEYWORDS = ['criada', 'criei', 'pronto', 'pronta', 'criado', 'tá criado', 'está criada', 'ta criado', 'esta criada', 'tá criada', 'ta criada', 'já criei', 'ja criei']
    const hasFinancialInstruction = /\b(\d{1,2}\s*x|\d{1,2}\s*vezes|parcelad|em\s+\d{1,2}|recorrente|mensal|por\s+m[eê]s|cart[aã]o|conta|categoria\s+\w+|subcategoria|receita|despesa|r\$\s*\d|\d+[,.]?\d*\s*reais?)\b/i.test(normalizedText)
    const isPostCreationConfirmation = !hasFinancialInstruction && POST_CREATION_KEYWORDS.some(k => normalizedText.includes(k))
    if (isPostCreationConfirmation && phoneUser.orgId) {
      // Check last assistant messages for category creation context
      const { data: recentAssistantMsgs } = await supabase
        .from('whatsapp_conversations')
        .select('content')
        .eq('phone', msgInfo.phone)
        .eq('role', 'assistant')
        .order('created_at', { ascending: false })
        .limit(4)
      const recentContext = (recentAssistantMsgs || []).map((m: any) => (m.content || '').toLowerCase()).join(' ')
      const mentionedCreation = /configurações|configuracoes|categoria|subcategoria|criar|crie|ainda não foi criada|não existe no seu perfil/.test(recentContext)

      if (mentionedCreation) {
        console.log(`🛡️ PRE-AI GUARD: Post-creation confirmation "${normalizedText}" — reloading custom categories`)
        interimTimer.cancel()
        typing.stop()

        // Reload custom categories fresh from DB (user may have just created one)
        const [freshCats, freshSubs] = await Promise.all([
          supabase.from('categorias').select('nome').eq('organization_id', phoneUser.orgId),
          supabase.from('subcategorias').select('nome, categoria').eq('organization_id', phoneUser.orgId),
        ])
        const freshCatNames = (freshCats.data || []).map((c: any) => c.nome)
        const freshSubNames = (freshSubs.data || []).map((s: any) => s.nome)

        // Try to find which category was mentioned in the creation context
        const categoryMentionMatch = recentContext.match(/categoria\s*["""]?\*?([^*"""\n,]+)\*?["""]?/i)
        const mentionedCatName = categoryMentionMatch?.[1]?.trim() || null
        const wasCreated = mentionedCatName && (
          freshCatNames.some((n: string) => n.toLowerCase() === mentionedCatName.toLowerCase()) ||
          freshSubNames.some((n: string) => n.toLowerCase() === mentionedCatName.toLowerCase())
        )

        const userName = phoneUser.userName || msgInfo.senderName || ''
        let confirmReply: string
        if (wasCreated) {
          confirmReply = [
            `Perfeito${userName ? `, ${userName}` : ''}! 🎉 Vi que *${mentionedCatName}* já está no seu perfil.`,
            '',
            '━━━━━━━━━━━━━━━',
            '*[1]* Mudar a categoria do último lançamento',
            '*[2]* Registrar um novo lançamento',
            '*[3]* Me dizer qual categoria usar',
            '',
            '_Responda com o número._',
          ].join('\n')
        } else {
          // Generic confirmation — categories may have been created but we can't identify which
          const allCustom = [...freshCatNames, ...freshSubNames]
          if (allCustom.length > 0) {
            confirmReply = [
              `Ótimo${userName ? `, ${userName}` : ''}! Suas categorias personalizadas estão atualizadas.`,
              '',
              '━━━━━━━━━━━━━━━',
              '*[1]* Mudar a categoria do último lançamento',
              '*[2]* Registrar um novo lançamento',
              '*[3]* Me dizer qual categoria usar',
              '',
              '_Responda com o número._',
            ].join('\n')
          } else {
            confirmReply = `Entendi${userName ? `, ${userName}` : ''}! Quando criar a categoria no app, volte e me diz que eu ajusto o lançamento pra você.`
          }
        }

        if (phoneUser.orgId && (wasCreated || [...freshCatNames, ...freshSubNames].length > 0)) {
          const pendingState = await readPendingImageResolutionContext(supabase, msgInfo.phone)
          await persistPendingImageResolution({
            supabase,
            phone: msgInfo.phone,
            organizationId: phoneUser.orgId,
            baseState: pendingState,
            kind: 'post_creation_followup',
            entryDescription: pendingState?.last_entry_snapshot?.descricao ?? pendingState?.last_entry_snapshot?.description ?? null,
            entryAmount: pendingState?.last_entry_snapshot?.valor ?? pendingState?.last_entry_snapshot?.amount ?? null,
            categoryName: mentionedCatName,
          })
        }

        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: confirmReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', confirmReply, msgInfo.type === 'image' ? 'image' : null, { action: 'post_creation_confirmation', mentioned_category: mentionedCatName, was_found: wasCreated }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: 'post_creation_confirmation', reply_message: confirmReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
    }

    // ─── PRE-AI GUARD: Suppress image in category-creation context ───
    if (msgInfo.type === 'image' && phoneUser.orgId) {
      const imageCaption = (msgInfo.text || '').trim().toLowerCase()
      const captionHasFinancialInstruction = /\b(\d{1,2}\s*x|\d{1,2}\s*vezes|parcelad|em\s+\d{1,2}|recorrente|mensal|por\s+m[eê]s|cart[aã]o|conta|categoria\s+\w+|subcategoria|receita|despesa|r\$\s*\d|\d+[,.]?\d*\s*reais?)\b/i.test(imageCaption)
      const captionIsPostCreation = !captionHasFinancialInstruction && POST_CREATION_KEYWORDS.some(k => imageCaption.includes(k))

      // Scenario A: Image WITH caption that is a post-creation confirmation (e.g. screenshot + "pronto")
      // → Treat as post_creation_confirmation directly, skip vision analysis
      if (captionIsPostCreation) {
        console.log(`🛡️ PRE-AI GUARD: Image with post-creation caption "${imageCaption}" — treating as confirmation`)
        interimTimer.cancel()
        typing.stop()

        const [freshCats, freshSubs] = await Promise.all([
          supabase.from('categorias').select('nome').eq('organization_id', phoneUser.orgId),
          supabase.from('subcategorias').select('nome, categoria').eq('organization_id', phoneUser.orgId),
        ])
        const freshCatNames = (freshCats.data || []).map((c: any) => c.nome)
        const freshSubNames = (freshSubs.data || []).map((s: any) => s.nome)
        const allCustom = [...freshCatNames, ...freshSubNames]
        const uName = phoneUser.userName || msgInfo.senderName || ''
        const captionConfirmReply = allCustom.length > 0
          ? [
            `Perfeito${uName ? `, ${uName}` : ''}! 🎉 Vi que suas categorias já estão atualizadas!`,
            '',
            '━━━━━━━━━━━━━━━',
            '*[1]* Mudar a categoria do último lançamento',
            '*[2]* Registrar um novo lançamento',
            '*[3]* Me dizer qual categoria usar',
            '',
            '_Responda com o número._',
          ].join('\n')
          : `Entendi${uName ? `, ${uName}` : ''}! Quando criar a categoria no app, volte e me diz que eu ajusto o lançamento pra você.`
        if (allCustom.length > 0) {
          const pendingState = await readPendingImageResolutionContext(supabase, msgInfo.phone)
          await persistPendingImageResolution({
            supabase,
            phone: msgInfo.phone,
            organizationId: phoneUser.orgId,
            baseState: pendingState,
            kind: 'post_creation_followup',
            entryDescription: pendingState?.last_entry_snapshot?.descricao ?? pendingState?.last_entry_snapshot?.description ?? null,
            entryAmount: pendingState?.last_entry_snapshot?.valor ?? pendingState?.last_entry_snapshot?.amount ?? null,
          })
        }
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: captionConfirmReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, imageCaption, captionConfirmReply, 'image', { action: 'post_creation_confirmation', source: 'image_caption' }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: 'post_creation_confirmation', reply_message: captionConfirmReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      // Scenario B: Standalone image (no caption) — check context
      if (!imageCaption) {
        const { data: recentAssistantImgMsgs } = await supabase
          .from('whatsapp_conversations')
          .select('metadata, created_at, content')
          .eq('phone', msgInfo.phone)
          .eq('role', 'assistant')
          .order('created_at', { ascending: false })
          .limit(4)
        const recentImgMsgs = recentAssistantImgMsgs || []
        const lastMsg = recentImgMsgs[0]
        const lastMeta = lastMsg?.metadata as any
        const lastCreatedAt = lastMsg?.created_at ? new Date(lastMsg.created_at).getTime() : 0
        const timeSinceLast = Date.now() - lastCreatedAt

        // B1: Right after post_creation_confirmation (<30s)
        const pendingState = await readPendingImageResolutionContext(supabase, msgInfo.phone)
        const lastSnapshot = pendingState?.last_entry_snapshot || null
        const entryDescription = lastSnapshot?.descricao ?? lastSnapshot?.description ?? null
        const entryAmount = lastSnapshot?.valor ?? lastSnapshot?.amount ?? null
        const recentImgContext = recentImgMsgs.map((m: any) => (m.content || '').toLowerCase()).join(' ')
        const mentionedCreationInImg = IMAGE_CONTEXT_KEYWORDS.test(recentImgContext)
        const financialSignal = IMAGE_FINANCIAL_HINTS.test(recentImgContext) || IMAGE_FINANCIAL_HINTS.test(imageCaption)

        if (lastMeta?.action === 'post_creation_confirmation' && timeSinceLast < 30_000) {
          console.log('🛡️ PRE-AI GUARD: redirecting standalone image after post_creation_confirmation (<30s) to contextual resolution')
          interimTimer.cancel()
          typing.stop()
          const reply = buildPendingImageResolutionReply({
            kind: 'post_creation_followup',
            entryDescription,
            entryAmount,
          })
          await persistPendingImageResolution({
            supabase,
            phone: msgInfo.phone,
            organizationId: phoneUser.orgId,
            baseState: pendingState,
            kind: 'post_creation_followup',
            entryDescription,
            entryAmount,
          })
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: reply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, '[imagem]', reply, 'image', { action: 'image_context_resolution', source: 'post_creation_confirmation' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'image_context_resolution', reply_message: reply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }

        // B2: Recent assistant messages mention category creation context (<2min)
        // → resolve contextualmente, a menos que haja sinal financeiro forte.
        if (timeSinceLast < 120_000 && mentionedCreationInImg && !financialSignal) {
            console.log('🛡️ PRE-AI GUARD: redirecting standalone image to contextual resolution — recent context mentions category creation')
            interimTimer.cancel()
            typing.stop()
            const resolutionKind: PendingImageResolutionKind = entryDescription ? 'ask_disambiguation' : 'generic_visual_context'
            const reply = buildPendingImageResolutionReply({
              kind: resolutionKind,
              entryDescription,
              entryAmount,
            })
            await persistPendingImageResolution({
              supabase,
              phone: msgInfo.phone,
              organizationId: phoneUser.orgId,
              baseState: pendingState,
              kind: resolutionKind,
              entryDescription,
              entryAmount,
            })
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: reply, kind: 'final_receipt', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, '[imagem]', reply, 'image', { action: 'image_context_resolution', source: 'context_suppression', financial_signal: false }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, action: 'image_context_resolution', reply_message: reply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
      }
    }

    if (isThanks && msgInfo.type === 'text') {
      console.log(`🛡️ PRE-AI GUARD: Thanks "${normalizedText}" — responding deterministically`)
      interimTimer.cancel()
      typing.stop()
      const userName = phoneUser.userName || msgInfo.senderName || ''
      const thanksReply = userName
        ? `De nada, ${userName}! Estou sempre aqui pra te ajudar com suas finanças. É só mandar!`
        : `De nada! Estou sempre aqui pra te ajudar. É só mandar!`
      await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: thanksReply, kind: 'final_receipt', messageId: messageId })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', thanksReply, null, { action: 'thanks_response' }, messageId || undefined)
      return new Response(JSON.stringify({ success: true, action: 'thanks_response', reply_message: thanksReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    if (isHelp && msgInfo.type === 'text') {
      console.log(`🛡️ PRE-AI GUARD: Help "${normalizedText}" — responding deterministically`)
      interimTimer.cancel()
      typing.stop()
      const userName = phoneUser.userName || msgInfo.senderName || ''
      const helpReply = `${userName ? `${userName}, a` : 'A'}qui vai o que eu posso fazer por você! 🚀\n\n` +
        `💰 *Registrar gastos/receitas*\nEx: "Almocei 45 reais" ou envie uma foto do comprovante\n\n` +
        `📊 *Consultar finanças*\nEx: "Como estão meus gastos?" ou "Quanto gastei em alimentação?"\n\n` +
        `💳 *Lançar em cartão de crédito*\nEx: "150 no Nubank restaurante"\n\n` +
        `📋 *Ver contas pendentes*\nEx: "Quais contas vencem essa semana?"\n\n` +
        `📈 *Verificar orçamentos*\nEx: "Como está meu orçamento?" ou "Estourei algum limite?"\n\n` +
        `📊 *Comparar meses*\nEx: "Gastei mais esse mês?" ou "Compara março com abril"\n\n` +
        `🎯 *Aportar em metas*\nEx: "Adiciona R$500 na reserva de emergência"\n\n` +
        `🎙️ *Enviar áudio*\nGrave um áudio descrevendo o gasto que eu registro!\n\n` +
        `❌ *Cancelar/corrigir*\nEx: "Cancela" ou "Eram 150, não 77"\n\n` +
        `Mande qualquer gasto que eu cuido do resto!`
      await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: helpReply, kind: 'final_receipt', messageId: messageId })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', helpReply, null, { action: 'help_response' }, messageId || undefined)
      return new Response(JSON.stringify({ success: true, action: 'help_response', reply_message: helpReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // For confirmations/negations/emojis, query last assistant message DIRECTLY from DB (bypass truncated history)
    const isInterceptCandidate = isShortConfirmation || isShortNegation || isEmojiConfirm || isEmojiOnly
    
    if (isInterceptCandidate || isGreeting || isInterestMessage) {
      // Direct DB query for the last assistant message (independent of history truncation)
      const { data: lastAssistantData } = await supabase
        .from('whatsapp_conversations')
        .select('content, metadata, created_at')
        .eq('phone', msgInfo.phone)
        .eq('organization_id', phoneUser.orgId)
        .eq('role', 'assistant')
        .order('created_at', { ascending: false })
        .limit(1)
      
      const lastAssistant = lastAssistantData?.[0]
      const lastMsgContent = (lastAssistant?.content || '').toLowerCase()
      const lastMeta = lastAssistant?.metadata || {}
      const completionIndicators = ['✅', 'registrei', 'lancei', 'registrado', 'lançado', 'confere?', 'está correto?', 'correto?']
      const wasTransactionJustCompleted = completionIndicators.some(ind => lastMsgContent.includes(ind.toLowerCase()))
      const wasRecentRegister = lastMeta.action === 'register' || lastMeta.interaction_status === 'resolved'

      // Handle INTEREST MESSAGES — first-time curiosity ("quero conhecer", "como funciona")
      // Greetings are now delegated to the AI (see <AXIA_RECEPTION_RULES> below).
      if (isInterestMessage) {
        console.log(`🛡️ PRE-AI GUARD: Interest "${normalizedText}" — checking first contact`)
        interimTimer.cancel()
        typing.stop()
        const fullName = phoneUser.userName || msgInfo.senderName || ''
        const firstName = (fullName.split(/\s+/)[0] || '').trim()

        // Check if this is the user's FIRST message ever
        const { count: conversationCount } = await supabase
          .from('whatsapp_conversations')
          .select('id', { count: 'exact', head: true })
          .eq('phone', msgInfo.phone)
          .eq('organization_id', phoneUser.orgId)
          .eq('role', 'user')

        const isFirstContact = (conversationCount || 0) <= 1

        let isTrial = false
        let trialEndsLabel = ''
        if (!isFirstContact && phoneUser.orgId && (phoneUser.planStatus === 'trial' || phoneUser.planStatus === 'trialing')) {
          const { data: orgRow } = await supabase
            .from('organizations')
            .select('trial_expires_at')
            .eq('id', phoneUser.orgId)
            .maybeSingle()
          if (orgRow?.trial_expires_at) {
            isTrial = true
            const d = new Date(orgRow.trial_expires_at)
            trialEndsLabel = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
          }
        }

        const greetReply = buildGreetingReply({ firstName, isFirstContact, isTrial, trialEndsLabel })
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: greetReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', greetReply, null, { action: isFirstContact ? 'first_contact' : 'interest' }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: isFirstContact ? 'first_contact' : 'interest', reply_message: greetReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      // Handle DUPLICATE_WARNING responses — deterministic confirm/reject/show
      const wasDuplicateWarning = (lastMeta as any)?.action === 'duplicate_warning'
      const isShowOriginalChoice = msgInfo.type === 'text' && (normalizedText === '3' || normalizedText === '3️⃣')
      if (wasDuplicateWarning && (isShortNegation || isShortConfirmation || isEmojiConfirm || isShowOriginalChoice)) {
        interimTimer.cancel()
        typing.stop()

        if (isShowOriginalChoice) {
          console.log(`🛡️ PRE-AI GUARD: User chose "3" after duplicate_warning — showing original`)
          const pendingTx = (lastMeta as any)?.pending_transaction
          const dupAmt = pendingTx?.amount
          const dupType = pendingTx?.type === 'income' ? 'income' : 'expense'
          const dupTable = dupType === 'income' ? 'contas_receber' : 'contas_pagar'
          let showReply = 'Não consegui localizar o lançamento original. Tenta de novo?'
          if (typeof dupAmt === 'number' && dupAmt > 0 && phoneUser.orgId) {
            const lo = dupAmt * 0.95, hi = dupAmt * 1.05
            const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
            const { data: orig } = await supabase
              .from(dupTable)
              .select('id, valor, descricao, categoria, subcategoria, created_at, data_vencimento')
              .eq('organization_id', phoneUser.orgId)
              .gte('created_at', since)
              .gte('valor', lo).lte('valor', hi)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle()
            if (orig) {
              const ago = Math.round((Date.now() - new Date(orig.created_at).getTime()) / 60000)
              const agoLbl = ago < 60 ? `há ${ago} min` : `há ${Math.round(ago / 60)}h`
              const valFmt = Number(orig.valor).toFixed(2).replace('.', ',')
              const catLbl = orig.categoria ? ` | 📂 *${displayCategory(orig.categoria)}*` : ''
              showReply = `📋 Lançamento original (${agoLbl}):\n\n💰 R$${valFmt}\n📝 ${orig.descricao || '—'}${catLbl}\n📅 ${orig.data_vencimento || '—'}\n\nResponda *1* pra registrar de novo, *2* pra ignorar.`
            }
          }
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: showReply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', showReply, null, { action: 'duplicate_warning', pending_transaction: (lastMeta as any)?.pending_transaction }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'duplicate_show_original', reply_message: showReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }

        if (isShortNegation) {
          console.log(`🛡️ PRE-AI GUARD: Negation "${normalizedText}" after duplicate_warning — rejecting duplicate`)
          const rejectReply = `Ok, não registrei. Se precisar de algo, é só mandar!`
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: rejectReply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', rejectReply, null, { action: 'duplicate_rejected' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'duplicate_rejected', reply_message: rejectReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        
        if (isShortConfirmation || isEmojiConfirm) {
          console.log(`🛡️ PRE-AI GUARD: Confirmation "${normalizedText}" after duplicate_warning — forcing registration`)
          try {
            const pendingTx = (lastMeta as any)?.pending_transaction
            const txAmount = pendingTx?.amount
            if (pendingTx && typeof txAmount === 'number' && txAmount > 0) {
            // Re-inject the pending transaction data into aiResult-like flow
            // We'll create the transaction directly here
            const today = todayBRT()
            const txDate = pendingTx.date || today
            const txType = pendingTx.type || 'expense'
            const txCategory = pendingTx.category || 'outros'
            const txSubcategory = pendingTx.subcategory || null
            const txDescription = pendingTx.description || ''
            const txCreditCardName = pendingTx.credit_card_name || null
            const orgType = phoneUser.orgType || 'individual'
            const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)
            const dupTxStatus = (isPersonalOrg || phoneUser.isOrgOwner) ? 'approved' : 'pending'
            
            let insertedId: string | null = null
            // Hoisted to outer scope so confirmation message (lines ~4915) can read these
            // even after the if/else branch closes.
            let creditCardResolvedName: string | null = null
            let dupClosingDay: number | null = null
            
            const { data: txAuditDup, error: txAuditDupErr } = await supabase.from('transactions').insert({
              user_id: phoneUser.userId,
              organization_id: phoneUser.orgId,
              type: txType === 'income' ? 'income' : 'expense',
              amount: txAmount,
              description: txDescription || txCategory,
              category: txCategory,
              source: 'whatsapp',
              status: dupTxStatus,
              ...(dupTxStatus === 'approved' ? { approved_at: new Date().toISOString(), approved_by: phoneUser.userId } : {}),
            }).select('id').maybeSingle()
            if (txAuditDupErr) throw new Error(`DB error (transactions): ${txAuditDupErr.message}`)
            if (!txAuditDup?.id) throw new Error('DB error: transactions insert returned no rows (RLS may have blocked)')

        if (txType === 'income') {
              const { data: inserted, error: insertErr } = await supabase.from('contas_receber').insert({
                user_id: phoneUser.userId,
                organization_id: phoneUser.orgId,
                descricao: txDescription,
                valor: txAmount,
                categoria: txCategory,
                subcategoria: txSubcategory,
                data_vencimento: txDate,
                data_recebimento: txDate,
                status: 'recebido',
                origin_transaction_id: txAuditDup.id,
              }).select('id').maybeSingle()
              if (insertErr) throw new Error(`DB error: ${insertErr.message}`)
              if (!inserted) throw new Error('DB error: Insert returned no rows (RLS may have blocked)')
              insertedId = inserted.id
            } else {
              // Find credit card if specified (using fuzzy match)
              let creditCardId: string | null = null
              let dupDueDay: number | null = null
              if (txCreditCardName) {
                const { data: cards } = await supabase.from('credit_cards')
                  .select('id, name, brand, closing_day, due_day')
                  .eq('organization_id', phoneUser.orgId!)
                  .eq('is_active', true)
                const match = findCardByName(cards || [], txCreditCardName)
                if (match) {
                  creditCardId = match.id
                  creditCardResolvedName = match.name
                  dupClosingDay = match.closing_day || null
                  dupDueDay = match.due_day || null
                }
              }
              
              // Look up classification rule for fornecedor/apelido
              let dupFornecedor: string | null = pendingTx.fornecedor || null
              let dupApelido: string | null = null
              const dupKeyword = (txDescription || '').trim().toLowerCase().split(/\s+/).filter((w: string) => w.length >= 3).slice(0, 3).join(' ')
              if (dupKeyword.length >= 3 && phoneUser.orgId) {
                const { data: dupRule } = await supabase.from('classification_rules')
                  .select('fornecedor, apelido')
                  .eq('organization_id', phoneUser.orgId)
                  .eq('keyword', dupKeyword)
                  .eq('tipo', 'pagar')
                  .maybeSingle()
                if (dupRule) {
                  dupFornecedor = dupRule.fornecedor || dupFornecedor
                  dupApelido = dupRule.apelido || null
                }
              }

              const isDupCardExpense = !!creditCardId
              const dupCpStatus = isDupCardExpense ? 'pendente' : 'pago'
              const dupCardResolved = isDupCardExpense
                ? resolveCardDueDate({ purchaseDate: txDate, closingDay: dupClosingDay, dueDay: dupDueDay })
                : { billing_month: null, data_vencimento: txDate }
              const { data: inserted, error: insertErr } = await supabase.from('contas_pagar').insert({
                user_id: phoneUser.userId,
                organization_id: phoneUser.orgId,
                descricao: txDescription,
                valor: txAmount,
                categoria: txCategory,
                subcategoria: txSubcategory,
                data_vencimento: dupCardResolved.data_vencimento,
                data_compra: txDate,
                status: dupCpStatus,
                fornecedor: dupFornecedor,
                apelido: dupApelido,
                ...(creditCardId ? { credit_card_id: creditCardId, forma_pagamento: 'Cartão de Crédito', billing_month: dupCardResolved.billing_month } : {}),
                ...(!isDupCardExpense ? { data_pagamento: txDate } : {}),
                classification_source: 'whatsapp',
                origin_transaction_id: txAuditDup.id,
              }).select('id').maybeSingle()
              if (insertErr) throw new Error(`DB error: ${insertErr.message}`)
              if (!inserted) throw new Error('DB error: Insert returned no rows (RLS may have blocked)')
              insertedId = inserted.id

              // Auto-learn classification rule (skip generic categories and weak keywords)
              if (phoneUser.orgId && phoneUser.userId && txCategory && txCategory !== 'outros') {
                const learnKeyword = extractKeywordSrv(dupFornecedor || txDescription, txDescription)
                if (learnKeyword && isValidLearnableKeyword(learnKeyword)) {
                  // Check if rule exists — only overwrite if source != 'manual'
                  const { data: existingRule } = await supabase.from('classification_rules')
                    .select('id, categoria, source')
                    .eq('organization_id', phoneUser.orgId)
                    .eq('keyword', learnKeyword)
                    .eq('tipo', 'pagar')
                    .maybeSingle()
                  if (existingRule && (existingRule as any).source === 'manual') {
                    console.log(`⏭️ Skipping auto-learn for "${learnKeyword}" — manual rule exists`)
                  } else {
                    await supabase.from('classification_rules').upsert({
                      keyword: learnKeyword, categoria: txCategory, subcategoria: txSubcategory || null,
                      fornecedor: dupFornecedor || null, apelido: dupApelido || null,
                      organization_id: phoneUser.orgId, user_id: phoneUser.userId, tipo: 'pagar',
                      source: 'auto',
                    }, { onConflict: 'organization_id,keyword,tipo', ignoreDuplicates: false }).then(({ error: learnErr }) => {
                      if (learnErr && learnErr.code !== '23505') console.warn('Auto-learn failed (dup_confirm):', learnErr.message)
                    })
                  }
                }
              }
            }

            const dupBillingMonth = creditCardResolvedName && dupClosingDay ? calcBillingMonth(txDate || new Date().toISOString().split('T')[0], dupClosingDay) : null
            const confirmReply = buildReceipt({
              type: 'expense',
              amount: txAmount,
              category: txCategory,
              subcategory: txSubcategory,
              description: txDescription,
              cardName: creditCardResolvedName,
              billingMonth: dupBillingMonth,
              dueDate: txDate || null,
              isPaid: dupTxStatus === 'approved',
            })
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: confirmReply, kind: 'final_receipt', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', confirmReply, null, { action: 'register', duplicate_confirmed: true, transaction_id: insertedId, amount: txAmount, interaction_status: 'resolved' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, action: 'duplicate_confirmed', reply_message: confirmReply, transaction_id: insertedId }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          } else {
            // No pending data found — fallback
            const fallbackReply = getRandomError('not_found_edit') + ' Me manda de novo o valor e do que foi?'
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: fallbackReply, kind: 'final_error', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', fallbackReply, null, { action: 'duplicate_confirm_fallback' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'duplicate_confirm_fallback', reply_message: fallbackReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
          } catch (dupConfirmErr) {
            const dupErrMsg = dupConfirmErr instanceof Error ? dupConfirmErr.message : 'unknown'
            const dupErrStack = dupConfirmErr instanceof Error ? dupConfirmErr.stack : ''
            console.error('❌ duplicate_confirmed handler error:', dupErrMsg, '\nStack:', dupErrStack, '\nlastMeta:', JSON.stringify(lastMeta))
            const minimalReply = getRandomError('db_error') + ' Me manda de novo o valor e a categoria que eu organizo aqui.'
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: minimalReply, kind: 'final_error', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', minimalReply, null, { 
              action: 'duplicate_confirm_error', 
              error: dupErrMsg,
              interaction_status: 'error_recovered'
            }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'duplicate_confirm_error' }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
        }
      }

      // Handle DATE_CONFIRMATION responses — confirm/reject previous-month transaction
      const wasDateConfirmation = (lastMeta as any)?.action === 'date_confirmation'
      if (wasDateConfirmation && (isShortNegation || isShortConfirmation || isEmojiConfirm)) {
        interimTimer.cancel()
        typing.stop()

        if (isShortNegation) {
          console.log(`🛡️ PRE-AI GUARD: Negation "${normalizedText}" after date_confirmation — cancelling`)
          const rejectReply = `Ok, não registrei. Se quiser registrar com a data de hoje, é só me mandar novamente!`
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: rejectReply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', rejectReply, null, { action: 'date_rejected' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'date_rejected', reply_message: rejectReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }

        if (isShortConfirmation || isEmojiConfirm) {
          console.log(`🛡️ PRE-AI GUARD: Confirmation "${normalizedText}" after date_confirmation — forcing registration`)
          try {
          const pendingTx = (lastMeta as any)?.pending_transaction
          const dateOrgType = phoneUser.orgType || 'individual'
          const dateIsPersonal = ['individual', 'couple', 'family'].includes(dateOrgType)
          const dateTxStatus = (dateIsPersonal || phoneUser.isOrgOwner) ? 'approved' : 'pending'
          // Support both single transaction and batch format
          const isBatch = pendingTx?.is_batch && Array.isArray(pendingTx?.transactions)
          const txList = isBatch ? pendingTx.transactions : (pendingTx && typeof pendingTx.amount === 'number' && pendingTx.amount > 0 ? [pendingTx] : [])

          if (txList.length > 0) {
            const batchType = pendingTx.type || 'expense'
            const insertedIds: string[] = []
            const confirmParts: string[] = []

            for (const tx of txList) {
              const txDate = tx.date || new Date().toISOString().split('T')[0]
              const txAmount = tx.amount || 0
              let txCategory = tx.category || 'outros'
              let txSubcategory = tx.subcategory || null
              let txDescription = tx.description || ''
              const txType = tx.type || batchType
              const txCreditCardName = tx.credit_card_name || null
              let txFornecedor: string | null = tx.fornecedor || null
              let txApelido: string | null = null

              if (typeof txAmount !== 'number' || txAmount <= 0) continue

              // Apply classification_rules
              const dateTipo = txType === 'income' ? 'receber' : 'pagar'
              const dateDescLower = txDescription.toLowerCase()
              if (phoneUser.orgId) {
                try {
                  const { data: dateRules } = await supabase.from('classification_rules')
                    .select('keyword, categoria, subcategoria, fornecedor, apelido')
                    .eq('organization_id', phoneUser.orgId)
                    .eq('tipo', dateTipo)
                  const dateMatchedRule = dateRules?.find((r: any) => dateDescLower.includes(r.keyword.toLowerCase()))
                  if (dateMatchedRule) {
                    txCategory = dateMatchedRule.categoria || txCategory
                    if (dateMatchedRule.subcategoria) txSubcategory = dateMatchedRule.subcategoria
                    if (dateMatchedRule.fornecedor) txFornecedor = dateMatchedRule.fornecedor
                    if (dateMatchedRule.apelido) txApelido = dateMatchedRule.apelido
                    console.log(`📏 Classification rule matched (date_confirm): "${dateMatchedRule.keyword}"`)
                  }
                } catch (e) { console.warn('Rules lookup error (date_confirm):', e) }
              }

              let insertedId: string | null = null
              // Hoisted so confirmation message (~5110) can read it after the if/else closes
              let creditCardResolvedName: string | null = null

              const { data: txAuditDate, error: txAuditDateErr } = await supabase.from('transactions').insert({
                user_id: phoneUser.userId,
                organization_id: phoneUser.orgId,
                type: txType === 'income' ? 'income' : 'expense',
                amount: txAmount,
                description: txDescription || txCategory,
                category: txCategory,
                source: 'whatsapp',
                status: dateTxStatus,
                ...(dateTxStatus === 'approved' ? { approved_at: new Date().toISOString(), approved_by: phoneUser.userId } : {}),
              }).select('id').maybeSingle()
              if (txAuditDateErr) throw new Error(`DB error (transactions): ${txAuditDateErr.message}`)
              if (!txAuditDate?.id) throw new Error('DB error: transactions insert returned no rows (RLS may have blocked)')

              if (txType === 'income') {
                const { data: inserted, error: insertErr } = await supabase.from('contas_receber').insert({
                  user_id: phoneUser.userId,
                  organization_id: phoneUser.orgId,
                  descricao: txDescription,
                  valor: txAmount,
                  categoria: txCategory,
                  subcategoria: txSubcategory,
                  data_vencimento: txDate,
                  data_recebimento: txDate,
                  status: 'recebido',
                  ...(txFornecedor ? { cliente: txFornecedor } : {}),
                  origin_transaction_id: txAuditDate.id,
                }).select('id').maybeSingle()
                if (insertErr) throw new Error(`DB error: ${insertErr.message}`)
                if (!inserted) throw new Error('DB error: Insert returned no rows (RLS may have blocked)')
                insertedId = inserted.id
              } else {
                let creditCardId: string | null = null
                let dateClosingDay: number | null = null
                let dateDueDay: number | null = null
                if (txCreditCardName) {
                  const { data: cards } = await supabase.from('credit_cards')
                    .select('id, name, brand, closing_day, due_day')
                    .eq('organization_id', phoneUser.orgId!)
                    .eq('is_active', true)
                  const match = findCardByName(cards || [], txCreditCardName)
                  if (match) {
                    creditCardId = match.id
                    creditCardResolvedName = match.name
                    dateClosingDay = match.closing_day || null
                    dateDueDay = match.due_day || null
                  }
                }

                const isDateCardExpense = !!creditCardId
                const dateCpStatus = isDateCardExpense ? 'pendente' : 'pago'
                const dateCardResolved = isDateCardExpense
                  ? resolveCardDueDate({ purchaseDate: txDate, closingDay: dateClosingDay, dueDay: dateDueDay })
                  : { billing_month: null, data_vencimento: txDate }
                const { data: inserted, error: insertErr } = await supabase.from('contas_pagar').insert({
                  user_id: phoneUser.userId,
                  organization_id: phoneUser.orgId,
                  descricao: txDescription,
                  valor: txAmount,
                  categoria: txCategory,
                  subcategoria: txSubcategory,
                  data_vencimento: dateCardResolved.data_vencimento,
                  data_compra: txDate,
                  status: dateCpStatus,
                  fornecedor: txFornecedor,
                  apelido: txApelido,
                  ...(!isDateCardExpense ? { data_pagamento: txDate } : {}),
                  ...(creditCardId ? { credit_card_id: creditCardId, forma_pagamento: 'Cartão de Crédito', billing_month: dateCardResolved.billing_month } : {}),
                  classification_source: 'whatsapp',
                  origin_transaction_id: txAuditDate.id,
                }).select('id').maybeSingle()
                if (insertErr) throw new Error(`DB error: ${insertErr.message}`)
                if (!inserted) throw new Error('DB error: Insert returned no rows (RLS may have blocked)')
                insertedId = inserted.id
              }

              // Auto-learn classification rule (skip generic categories and weak keywords)
              if (phoneUser.orgId && phoneUser.userId && txCategory && txCategory !== 'outros') {
                const learnKw = extractKeywordSrv(txFornecedor || txDescription, txDescription)
                if (learnKw && isValidLearnableKeyword(learnKw)) {
                  // Check if rule exists — only overwrite if source != 'manual'
                  const { data: existingDateRule } = await supabase.from('classification_rules')
                    .select('id, categoria, source')
                    .eq('organization_id', phoneUser.orgId)
                    .eq('keyword', learnKw)
                    .eq('tipo', dateTipo)
                    .maybeSingle()
                  if (existingDateRule && (existingDateRule as any).source === 'manual') {
                    console.log(`⏭️ Skipping auto-learn for "${learnKw}" — manual rule exists`)
                  } else {
                    supabase.from('classification_rules').upsert({
                      keyword: learnKw, categoria: txCategory, subcategoria: txSubcategory || null,
                      fornecedor: txFornecedor || null, apelido: txApelido || null,
                      organization_id: phoneUser.orgId, user_id: phoneUser.userId, tipo: dateTipo,
                      source: 'auto',
                    }, { onConflict: 'organization_id,keyword,tipo', ignoreDuplicates: false }).then(({ error: learnErr }) => {
                      if (learnErr && learnErr.code !== '23505') console.warn('Auto-learn failed (date_confirm):', learnErr.message)
                    })
                  }
                }
              }

              if (insertedId) insertedIds.push(insertedId)
              const valorFmt = txAmount.toFixed(2).replace('.', ',')
              const dateCardLabel = creditCardResolvedName ? ` no cartão *${creditCardResolvedName}*` : ''
              const dateCatLabel = displayCategory(txCategory)
              const dateSubLabel = txSubcategory ? ` (${txSubcategory})` : ''
              confirmParts.push(`R$${valorFmt}${dateCardLabel} — *${dateCatLabel}*${dateSubLabel}${txDescription ? ` — ${txDescription}` : ''}`)
            }

            const confirmReply = insertedIds.length === 1
              ? `✅ Lancei 1 transação:\n${confirmParts[0] || ''}\n\nSe algo estiver errado, me avise!`
              : `✅ Lancei ${insertedIds.length} transações:\n${confirmParts.map(p => `• ${p}`).join('\n')}\n\nSe algo estiver errado, me avise!`
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: confirmReply, kind: 'final_receipt', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', confirmReply, null, { action: 'register', date_confirmed: true, transaction_ids: insertedIds, batch_count: insertedIds.length, interaction_status: 'resolved' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, action: 'date_confirmed', reply_message: confirmReply, transaction_id: insertedIds[0] || null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          } else {
            const fallbackReply = getRandomError('not_found_edit') + ' Me manda de novo o valor e do que foi?'
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: fallbackReply, kind: 'final_error', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', fallbackReply, null, { action: 'date_confirm_fallback' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'date_confirm_fallback', reply_message: fallbackReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
          } catch (dateConfirmErr) {
            const dateErrMsg = dateConfirmErr instanceof Error ? dateConfirmErr.message : 'unknown'
            const dateErrStack = dateConfirmErr instanceof Error ? dateConfirmErr.stack : ''
            console.error('❌ date_confirmed handler error:', dateErrMsg, '\nStack:', dateErrStack, '\nlastMeta:', JSON.stringify(lastMeta))
            const minimalReply = getRandomError('db_error') + ' Me manda de novo o valor e a categoria que eu organizo aqui.'
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: minimalReply, kind: 'final_error', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', minimalReply, null, { 
              action: 'date_confirm_error', 
              error: dateErrMsg,
              interaction_status: 'error_recovered'
            }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'date_confirm_error' }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }
        }
      }

      // ─── Handle BUDGET_ALERT follow-up responses (menu options [A-D] or sim/não) ───
      // Namespace de letras [A][B][C][D] isolado do recibo [1-4]. Aceita também
      // [1-4] legacy por compatibilidade com mensagens antigas ainda em janela TTL.
      const wasBudgetAlert = (lastMeta as any)?.action === 'budget_alert' && !!(lastMeta as any)?.budget_alert
      if (wasBudgetAlert && msgInfo.type === 'text') {
        const budgetMeta = (lastMeta as any).budget_alert as { category: string; categoryDisplay: string; pct: number }
        const letterMatch = normalizedText.match(/^\s*([a-d])\s*$/i)?.[1]?.toUpperCase() || null
        const letterToChoice: Record<string, string> = { A: '1', B: '2', C: '3', D: '4' }
        const numericMatch = normalizedText.match(/^([1-4])([\s.\-)º°]|$)/)?.[1] || null
        const menuChoice = (letterMatch && letterToChoice[letterMatch]) || numericMatch || null
        const isAcceptance = isShortConfirmation || /^(quero|vamos|claro|com certeza|bora|pode|aceito|gostaria|me ajuda|me ajude|por favor)\b/.test(normalizedText)
        const isRejection = isShortNegation || /^(n[ãa]o,? obrigad[oa]|deixa pra l[áa]|outra hora|agora n[ãa]o|depois|valeu mas n[ãa]o)\b/.test(normalizedText)

        if (menuChoice || isAcceptance || isRejection) {
          interimTimer.cancel()
          typing.stop()
          console.log(`🛡️ PRE-AI GUARD: budget_alert follow-up: choice="${menuChoice || (isAcceptance ? 'sim' : 'não')}" letter="${letterMatch || ''}" cat=${budgetMeta.category}`)

          // REJECTION → polite close
          if (isRejection && !menuChoice) {
            const rejReply = `Tudo bem! Quando quiser conversar sobre orçamento, é só chamar.`
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: rejReply, kind: 'final_receipt', messageId: messageId })
            await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', rejReply, null, { action: 'budget_alert_dismissed', interaction_status: 'resolved' }, messageId || undefined)
            return new Response(JSON.stringify({ success: true, action: 'budget_alert_dismissed', reply_message: rejReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
          }

          // Default to option 1 (A) if user just said "sim/quero" without picking
          const choice = menuChoice || '1'
          let actionReply = ''
          let actionMeta: any = { action: 'budget_alert_action', menu_choice: choice, category: budgetMeta.category, interaction_status: 'resolved' }

          try {
            if (choice === '1') {
              // List month's purchases of that category
              const result = await executeFinanceQuery(supabase, phoneUser.orgId!, { query_type: 'category_expenses', category_filter: budgetMeta.category, month_offset: 0 })
              const txs = (result.transactions || result.entries || []) as any[]
              if (txs.length === 0) {
                actionReply = `Não encontrei lançamentos em *${budgetMeta.categoryDisplay}* este mês.`
              } else {
                const top = txs.slice(0, 15)
                const lines = top.map((t: any, i: number) => `${i + 1}. R$${Number(t.valor || t.amount || 0).toFixed(0).padStart(4)} — ${t.descricao || t.description || 'sem descrição'}${t.data_vencimento ? ` _(${t.data_vencimento.slice(8, 10)}/${t.data_vencimento.slice(5, 7)})_` : ''}`)
                const total = txs.reduce((s: number, t: any) => s + Number(t.valor || t.amount || 0), 0)
                const more = txs.length > 15 ? `\n_(...e mais ${txs.length - 15} lançamentos)_` : ''
                actionReply = `📋 *Compras de ${budgetMeta.categoryDisplay} este mês* (${txs.length} lançamentos — R$${total.toFixed(0)}):\n\n${lines.join('\n')}${more}`
              }
            } else if (choice === '2') {
              // Compare with previous month
              const cmp = await executeCompareMonths(supabase, phoneUser.orgId!, -1)
              const catRow = (cmp.categories || []).find((c: any) => normalizeCategory(c.categoria) === budgetMeta.category)
              if (!catRow) {
                actionReply = `Não tenho dados suficientes pra comparar *${budgetMeta.categoryDisplay}* com o mês passado.`
              } else {
                const arrow = catRow.variacao_pct > 0 ? '🔺' : catRow.variacao_pct < 0 ? '🔻' : '➖'
                actionReply = `📊 *${budgetMeta.categoryDisplay} — comparativo*\n\n• Este mês: *R$${catRow.current.toFixed(0)}*\n• Mês passado: R$${catRow.previous.toFixed(0)}\n• Variação: ${arrow} *${Math.abs(catRow.variacao_pct).toFixed(1)}%*\n\n${catRow.variacao_pct > 20 ? '⚠️ Alta significativa — vale revisar onde foi o aumento.' : catRow.variacao_pct < -10 ? '✅ Você está gastando menos! Continue assim.' : 'Variação dentro do esperado.'}`
              }
            } else if (choice === '3') {
              // Suggest realistic limit based on last 3 months avg
              const months = await Promise.all([0, -1, -2, -3].map(off => executeFinanceQuery(supabase, phoneUser.orgId!, { query_type: 'category_breakdown', month_offset: off })))
              const totals: number[] = []
              for (const m of months) {
                const cat = (m.categories || []).find((c: any) => normalizeCategory(c.categoria) === budgetMeta.category)
                if (cat) totals.push(Number(cat.total))
              }
              if (totals.length < 2) {
                actionReply = `Preciso de pelo menos 2 meses de histórico em *${budgetMeta.categoryDisplay}* pra sugerir um limite realista.`
              } else {
                const avg = totals.reduce((s, v) => s + v, 0) / totals.length
                const max = Math.max(...totals)
                const suggestion = Math.round(avg * 1.1 / 10) * 10 // 10% above avg, rounded
                actionReply = `💡 *Sugestão de limite para ${budgetMeta.categoryDisplay}*\n\nNos últimos ${totals.length} meses você gastou:\n${totals.map((v, i) => `• Mês ${i === 0 ? 'atual' : `-${i}`}: R$${v.toFixed(0)}`).join('\n')}\n\n📊 Média: *R$${avg.toFixed(0)}* | Máximo: R$${max.toFixed(0)}\n\n✅ *Sugestão: R$${suggestion}* (média + 10% de folga)\n\nQuer que eu ajuste o orçamento? Acesse o app em *${AXIA_URLS.budgets}*.`
              }
            } else if (choice === '4') {
              // Setup daily follow-up until end of month
              const today = new Date()
              const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0)
              const activeUntil = lastDay.toISOString().split('T')[0]

              const { error: upErr } = await supabase.from('budget_followups').upsert({
                organization_id: phoneUser.orgId!,
                user_id: phoneUser.userId,
                category: budgetMeta.category,
                frequency: 'daily',
                active_until: activeUntil,
                last_sent_at: null,
              }, { onConflict: 'organization_id,category' })

              if (upErr) {
                console.error('budget_followups upsert error:', upErr)
                actionReply = `Tive um problema técnico ao configurar o alerta. Tenta de novo em alguns minutos? 🙏`
              } else {
                actionReply = `✅ *Alerta diário ativado!*\n\nVou te mandar uma mensagem por dia com seu gasto em *${budgetMeta.categoryDisplay}* até *${activeUntil.slice(8, 10)}/${activeUntil.slice(5, 7)}* (fim do mês).\n\nSe quiser cancelar antes, é só me dizer "*cancela alerta de ${budgetMeta.categoryDisplay}*".`
                actionMeta.followup_until = activeUntil
              }
            }
          } catch (handlerErr) {
            console.error('budget_alert handler error:', handlerErr)
            actionReply = `Tive um pequeno contratempo. Pode tentar de novo em alguns segundos? 🙏`
          }

          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: actionReply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', actionReply, null, actionMeta, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'budget_alert_action', menu_choice: choice, reply_message: actionReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
      }

      // ─── Handle "cancela alerta de [categoria]" — disable budget followup ───
      const cancelFollowupMatch = normalizedText.match(/^cancela(?:r)? alerta(?:s)? (?:de |do |da )?(.+)$/)
      if (cancelFollowupMatch && phoneUser.orgId) {
        interimTimer.cancel()
        typing.stop()
        const targetCat = normalizeCategory(cancelFollowupMatch[1].trim())
        const { data: deleted } = await supabase.from('budget_followups').delete().eq('organization_id', phoneUser.orgId).eq('category', targetCat).select('id')
        const cancelReply = (deleted && deleted.length > 0)
          ? `✅ Alerta diário de *${displayCategory(targetCat)}* cancelado. Sem mais lembretes!`
          : `Não encontrei nenhum alerta ativo de *${displayCategory(targetCat)}*. Tudo certo!`
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: cancelReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', cancelReply, null, { action: 'budget_followup_cancelled', category: targetCat }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: 'budget_followup_cancelled', reply_message: cancelReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      // ─── Handle ASK_CLARIFICATION (low-confidence type) responses ───
      const wasAskClarification = (lastMeta as any)?.action === 'ask_clarification'
      const askPendingTx = (lastMeta as any)?.pending_transaction
      const correctionRegex = /\b(e|eh|é)\s+(receita|despesa|entrada|saida|saída)\b|\bmuda\s+pra?\s+(receita|despesa)\b/i
      const correctionMatch = msgInfo.type === 'text' && (msgInfo.text || '').match(correctionRegex)
      const wantsIncome = correctionMatch && /receita|entrada/i.test(correctionMatch[0])
      const wantsExpense = correctionMatch && /despesa|saida|saída/i.test(correctionMatch[0])

      if (wasAskClarification && askPendingTx && phoneUser.orgId && phoneUser.userId &&
          (isShortConfirmation || isEmojiConfirm || correctionMatch)) {
        interimTimer.cancel()
        typing.stop()
        try {
          const pendingType = askPendingTx.type === 'income' ? 'income' : 'expense'
          const finalType: 'income' | 'expense' = wantsIncome ? 'income' : (wantsExpense ? 'expense' : pendingType)
          const flipped = finalType !== pendingType
          console.log(`🛡️ PRE-AI GUARD: ask_clarification reply "${normalizedText}" → register as ${finalType}${flipped ? ' (flipped)' : ''}`)

          const txAmount = askPendingTx.amount
          const txDate = askPendingTx.date || todayBRT()
          let txCategory = askPendingTx.category || (finalType === 'income' ? 'outros_receita' : 'outros')
          let txSubcategory = askPendingTx.subcategory || null
          const txDescription = askPendingTx.description || ''
          const txFornecedor = askPendingTx.fornecedor || null

          const catType = FALLBACK_CATEGORY_TYPES[txCategory]
          if (finalType === 'income' && catType === 'pagar') { txCategory = 'outros_receita'; txSubcategory = null }
          if (finalType === 'expense' && catType === 'receber') { txCategory = 'outros'; txSubcategory = null }

          const { data: clarificationTx, error: clarificationTxErr } = await supabase.from('transactions').insert({
            user_id: phoneUser.userId, organization_id: phoneUser.orgId,
            type: finalType, amount: txAmount, description: txDescription || txCategory, category: txCategory,
            source: 'whatsapp', status: 'approved', approved_at: new Date().toISOString(), approved_by: phoneUser.userId,
          }).select('id').maybeSingle()
          if (clarificationTxErr) throw new Error(`DB error (transactions): ${clarificationTxErr.message}`)
          const txId = clarificationTx?.id || null
          if (!txId) throw new Error('DB error: transactions insert returned no rows (RLS may have blocked)')

          let insertedId: string | null = null
          if (finalType === 'income') {
            const { data: ins } = await supabase.from('contas_receber').insert({
              user_id: phoneUser.userId, organization_id: phoneUser.orgId,
              descricao: txDescription, valor: txAmount, categoria: txCategory, subcategoria: txSubcategory,
              data_vencimento: txDate, data_recebimento: txDate, status: 'recebido', classification_source: 'whatsapp',
              origin_transaction_id: txId,
            }).select('id').maybeSingle()
            insertedId = ins?.id || null
          } else {
            // Resolve cartão se mencionado no pending_transaction (cobre o path órfão ask_clarification)
            let askCardId: string | null = null
            let askBillingMonth: string | null = null
            let askVenc: string = txDate
            let askFormaPagamento: string | null = null
            const askCardName = (askPendingTx as any)?.card || (askPendingTx as any)?.card_name || null
            if (askCardName) {
              const { data: askCard } = await supabase
                .from('credit_cards')
                .select('id, closing_day, due_day')
                .eq('organization_id', phoneUser.orgId)
                .ilike('name', `%${askCardName}%`)
                .eq('is_active', true)
                .maybeSingle()
              if (askCard?.id) {
                askCardId = askCard.id
                askFormaPagamento = 'credito'
                const askResolved = resolveCardDueDate({
                  purchaseDate: txDate,
                  closingDay: askCard.closing_day,
                  dueDay: askCard.due_day,
                })
                askBillingMonth = askResolved.billing_month
                askVenc = askResolved.data_vencimento
                console.log('[ask_clarification][card-due]', JSON.stringify({
                  card: askCardName, askCardId, closingDay: askCard.closing_day, dueDay: askCard.due_day,
                  txDate, askBillingMonth, askVenc,
                }))
              }
            }
            const askStatus = askCardId ? 'pendente' : 'pago'
            const { data: ins } = await supabase.from('contas_pagar').insert({
              user_id: phoneUser.userId, organization_id: phoneUser.orgId,
              descricao: txDescription, valor: txAmount, categoria: txCategory, subcategoria: txSubcategory,
              data_vencimento: askVenc, data_compra: txDate,
              data_pagamento: askCardId ? null : txDate,
              status: askStatus,
              fornecedor: txFornecedor, classification_source: 'whatsapp',
              credit_card_id: askCardId, billing_month: askBillingMonth,
              forma_pagamento: askFormaPagamento,
              origin_transaction_id: txId,
            }).select('id').maybeSingle()
            insertedId = ins?.id || null
          }

          await learnTypeCorrectionSql(
            supabase, txFornecedor, txDescription,
            finalType === 'income' ? 'receber' : 'pagar',
            phoneUser.orgId, phoneUser.userId, txCategory, txSubcategory,
          )

          const valorFmt = Number(txAmount).toFixed(2).replace('.', ',')
          const tipoEmoji = finalType === 'income' ? '💰' : '💸'
          const tipoLabel = finalType === 'income' ? 'Receita' : 'Despesa'
          const catLabel = displayCategory(txCategory)
          const learnedKw = extractKeywordSrv(txFornecedor, txDescription)
          const learnSuffix = (flipped && learnedKw) ? `\n\n📚 Aprendi que *"${learnedKw}"* é ${tipoLabel.toLowerCase()} pra próximas vezes!` : ''
          const reply = `${tipoEmoji} *${tipoLabel} registrada*: R$${valorFmt} em *${catLabel}*.${learnSuffix}`

          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: reply, kind: 'final_receipt', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', reply, null, {
            action: 'register', from_clarification: true, type: finalType, transaction_id: txId,
            ...(finalType === 'income' ? { contas_receber_id: insertedId } : { contas_pagar_id: insertedId }),
            amount: txAmount, interaction_status: 'resolved',
          }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, action: 'clarification_resolved', reply_message: reply, transaction_id: txId }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        } catch (clarErr) {
          console.error('❌ ask_clarification handler error:', clarErr instanceof Error ? clarErr.message : clarErr)
        }
      }

      // Handle SHORT NEGATIONS — deterministic undo (skip if last was duplicate_warning)
      if (isShortNegation && !wasDuplicateWarning && !wasDateConfirmation && (wasTransactionJustCompleted || wasRecentRegister)) {
        console.log(`🛡️ PRE-AI GUARD: Negation "${normalizedText}" after transaction — executing deterministic undo`)
        interimTimer.cancel()
        typing.stop()
        const undoResult = await executeUndoLastEntry(supabase, msgInfo.phone, phoneUser.orgId!)
        const negReply = undoResult.success
          ? `${undoResult.message}`
          : `${undoResult.message}`
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: negReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', negReply, null, { action: 'negation_undo', undo_result: undoResult }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: 'negation_undo', reply_message: negReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      // Handle SHORT CONFIRMATIONS + EMOJI CONFIRMS after completed transaction
      if ((isShortConfirmation || isEmojiConfirm) && !wasDuplicateWarning && !wasDateConfirmation && (wasTransactionJustCompleted || wasRecentRegister)) {
        console.log(`🛡️ PRE-AI GUARD: Confirmation "${msgInfo.text}" after completed transaction — responding deterministically`)
        interimTimer.cancel()
        typing.stop()
        const userName = phoneUser.userName || msgInfo.senderName || ''
        const confirmReply = userName
          ? `Perfeito, ${userName}! Confirmado ✅ Se precisar de mais alguma coisa, é só mandar.`
          : `Perfeito, confirmado! ✅ Se precisar de mais alguma coisa, é só mandar.`
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: confirmReply, kind: 'final_receipt', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', confirmReply, null, { action: 'confirmation_ack', interaction_status: 'resolved' }, messageId || undefined)
        return new Response(JSON.stringify({ success: true, action: 'confirmation_ack', reply_message: confirmReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      // Handle standalone EMOJI (not a confirm emoji, or no recent transaction) — ignore silently
      if (isEmojiOnly && !isEmojiConfirm) {
        console.log(`🛡️ PRE-AI GUARD: Standalone emoji "${msgInfo.text}" — ignoring silently`)
        interimTimer.cancel()
        typing.stop()
        // Save to conversation history so emoji doesn't disappear from the record
        if (phoneUser.orgId) {
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', '', null, { action: 'emoji_ignored' }, messageId || undefined)
        }
        return new Response(JSON.stringify({ success: true, action: 'ignored', reason: 'emoji_only' }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
    }

    // ─── PRE-AI GUARD: Deterministic "value + category" pattern ──────────────
    // Intercepts messages like "67,00 lazer", "150 alimentação", "45.50 transporte"
    // and registers directly without calling AI — 100% reliable, zero AI credits.
    if (msgInfo.type === 'text' && phoneUser.orgId && normalizedText) {
      // Skip deterministic guard if message looks like a time/scheduling pattern
      const timePatternMatch = normalizedText.match(/^\s*\d{1,2}\s*[h:]\s*\d{0,2}/i)
      const schedulingKeywords = ['reunião', 'reuniao', 'consulta', 'dentista', 'agenda', 'agendar',
        'marcar', 'compromisso', 'lembrete', 'encontro', 'call', 'meeting', 'horario', 'horário']
      const hasSchedulingKeyword = schedulingKeywords.some(k => normalizedText.includes(k))
      const isSchedulingContext = !!(timePatternMatch || hasSchedulingKeyword)

      if (isSchedulingContext) {
        console.log(`📅 PRE-AI GUARD: Scheduling context detected "${normalizedText}" — skipping deterministic guard, letting AI handle`)
      }

      const valueCatMatch = !isSchedulingContext ? normalizedText.match(/^\s*(\d+[.,]\d{0,2}|\d+)\s+(.+)\s*$/i) : null
      if (valueCatMatch) {
        const rawAmount = valueCatMatch[1].replace(',', '.')
        const parsedAmount = parseFloat(rawAmount)
        const rawCatToken = valueCatMatch[2].trim()

        if (parsedAmount > 0 && rawCatToken.length >= 2 && rawCatToken.split(/\s+/).length <= 3) {
          // Load categories for this org (init maps if not done yet)
          await initCategoryMaps(supabase, phoneUser.orgId)

          // Load custom categories
          const [guardCatsRes, guardSubsRes] = await Promise.all([
            supabase.from('categorias').select('nome').eq('organization_id', phoneUser.orgId),
            supabase.from('subcategorias').select('nome, categoria').eq('organization_id', phoneUser.orgId),
          ])
          const guardCustomCatNames = (guardCatsRes.data || []).map((c: any) => c.nome)

          // Try to normalize the category token
          const normalizedCat = normalizeCategory(rawCatToken, guardCustomCatNames)

          // Only proceed if category was recognized (not "outros" fallback from unknown input)
          const catWasRecognized = normalizedCat !== 'outros' || stripAccents(rawCatToken.toLowerCase()) === 'outros'

          if (catWasRecognized) {
            console.log(`🛡️ PRE-AI GUARD: Deterministic "value+category" match: R$${parsedAmount} → ${normalizedCat} (from "${rawCatToken}")`)
            interimTimer.cancel()
            typing.stop()

            const resolvedUserId = phoneUser.userId
            const today = todayBRT()
            const catDisplay = displayCategory(normalizedCat)
            const valorFmt = parsedAmount.toFixed(2).replace('.', ',')

            // Dedup check
            const duplicate = await checkRecentDuplicate(supabase, phoneUser.orgId, 'expense', parsedAmount, normalizedCat, null)
            if (duplicate) {
              const agoMs = Date.now() - new Date(duplicate.created_at).getTime()
              const agoMin = Math.round(agoMs / 60000)
              const dupValFmt = duplicate.valor.toFixed(2).replace('.', ',')
              const agoLabel = agoMin < 60 ? `há ${agoMin} min` : `há ${Math.round(agoMin / 60)}h`
              const dupReply = `⚠️ Já registrei um lançamento parecido ${agoLabel}:\n\n💰 R$${dupValFmt} | 📂 *${catDisplay}*\n\n_Posso registrar mesmo assim (vão ficar 2), ignorar este, ou te mostrar o original — me diz o que prefere._`
              await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: dupReply, kind: 'final_receipt', messageId: messageId })
              await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', dupReply, null, {
                action: 'duplicate_warning',
                pending_transaction: { amount: parsedAmount, category: normalizedCat, description: rawCatToken, type: 'expense', date: today },
              }, messageId || undefined)
              return new Response(JSON.stringify({ success: true, action: 'duplicate_warning', reply_message: dupReply, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }

            const { data: guardTxAudit, error: guardTxAuditErr } = await supabase.from('transactions').insert({
              amount: parsedAmount,
              category: normalizedCat,
              description: catDisplay,
              ai_summary: 'Registro determinístico (guard "valor+categoria")',
              sender_name: msgInfo.senderName || null,
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId,
              status: 'approved',
              confidence_score: 1.0,
              source: 'whatsapp',
              raw_message: msgInfo.text || null,
              submitted_by_phone: msgInfo.phone || null,
              approved_at: new Date().toISOString(),
              approved_by: resolvedUserId,
            }).select('id').maybeSingle()

            if (guardTxAuditErr || !guardTxAudit?.id) {
              console.error(`❌ PRE-AI GUARD audit insert error: ${guardTxAuditErr?.message || 'no data returned'}`)
            } else {
            // Insert into contas_pagar
            const { data: cpData, error: cpErr } = await supabase.from('contas_pagar').insert({
              valor: parsedAmount,
              categoria: normalizedCat,
              descricao: catDisplay,
              data_vencimento: today,
              status: 'pendente',
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId,
              observacoes: 'Registrado via WhatsApp (guard determinístico)',
              classification_source: 'whatsapp',
              origin_transaction_id: guardTxAudit.id,
            }).select('id').maybeSingle()

            if (cpErr || !cpData) {
              console.error(`❌ PRE-AI GUARD insert error: ${cpErr?.message || 'no data returned'}`)
              // Fall through to AI
            } else {
              const cpId = cpData.id
              const txId = guardTxAudit.id
              console.log(`✅ PRE-AI GUARD: Registered contas_pagar ${cpId}`)

              // Build reply with budget alert (recibo padronizado)
              let guardReply = buildReceipt({
                type: 'expense',
                amount: parsedAmount,
                category: normalizedCat,
                description: catDisplay,
                isPaid: false,
              })

              // Check budget for this category
              const currentMonthYear = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
              const { data: catBudgets } = await supabase.from('budgets')
                .select('monthly_limit')
                .eq('organization_id', phoneUser.orgId)
                .eq('month_year', currentMonthYear)
                .eq('category', normalizedCat)
                .limit(1)

              let budgetAlertMeta: { category: string; categoryDisplay: string; pct: number } | null = null
              if (catBudgets && catBudgets.length > 0) {
                const budgetLimit = catBudgets[0].monthly_limit
                const currentMonthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0]
                const currentMonthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).toISOString().split('T')[0]
                const { data: monthExpenses } = await supabase.from('contas_pagar')
                  .select('valor')
                  .eq('organization_id', phoneUser.orgId)
                  .eq('categoria', normalizedCat)
                  .in('status', ['pago', 'pendente'])
                  .gte('data_vencimento', currentMonthStart)
                  .lte('data_vencimento', currentMonthEnd)

                const totalSpent = (monthExpenses || []).reduce((s: number, e: any) => s + Number(e.valor), 0)
                const pct = budgetLimit > 0 ? Math.round((totalSpent / budgetLimit) * 100) : 0
                const spentFmt = totalSpent.toFixed(0)
                const limitFmt = budgetLimit.toFixed(0)

                if (pct >= 100) {
                  guardReply += `\n\n🔴 *Orçamento de ${catDisplay} estourou:* R$${spentFmt}/R$${limitFmt} (${pct}%)\n\n_Quer que eu liste as compras, compare com o mês passado, sugira um novo limite ou ative alerta diário pra *${catDisplay}*? Fala do seu jeito._`
                  budgetAlertMeta = { category: normalizedCat, categoryDisplay: catDisplay, pct }
                } else if (pct >= 80) {
                  guardReply += `\n\n⚠️ *Orçamento de ${catDisplay} em ${pct}%:* R$${spentFmt}/R$${limitFmt}\n\n_Quer que eu liste as compras, compare com o mês passado, sugira um novo limite ou ative alerta diário pra *${catDisplay}*? Fala do seu jeito._`
                  budgetAlertMeta = { category: normalizedCat, categoryDisplay: catDisplay, pct }
                } else if (pct >= 50) {
                  guardReply += `\n\n📊 Orçamento de *${catDisplay}*: ${pct}% (*R$${spentFmt}/R$${limitFmt}*).`
                }
              }

              await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: guardReply, kind: 'final_receipt', messageId: messageId })
              await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || '', guardReply, null, {
                action: budgetAlertMeta ? 'budget_alert' : 'register',
                amount: parsedAmount,
                category: normalizedCat,
                transaction_id: txId,
                source: 'deterministic_guard',
                interaction_status: 'resolved',
                ...(budgetAlertMeta ? { budget_alert: budgetAlertMeta } : {}),
              }, messageId || undefined)

              return new Response(JSON.stringify({ success: true, action: 'register', reply_message: guardReply, transaction_id: txId }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }
            }
          }
        }
      }
    }

    // ─── PRE-AI LIMIT CHECK (before AI call to avoid wasting cost) ───
    // Just checks if user is already at limit — actual increment happens AFTER AI call based on real token usage
    if (waLimit > 0) {
      const { data: currentUsage } = await supabase
        .from('usage_counters')
        .select('whatsapp_count')
        .eq('organization_id', phoneUser.orgId)
        .eq('period', currentMonthBRT())
        .maybeSingle()
      const currentCount = currentUsage?.whatsapp_count || 0
      if (currentCount >= waLimit) {
        typing.stop()
        interimTimer.cancel()

        // Smart dedup: check if we already sent a usage limit warning in the last 6 hours
        const usageLimitCutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
        const { data: recentUsageWarning } = await supabase
          .from('whatsapp_conversations')
          .select('id, metadata')
          .eq('phone', msgInfo.phone)
          .eq('organization_id', phoneUser.orgId)
          .eq('role', 'assistant')
          .gte('created_at', usageLimitCutoff)
          .order('created_at', { ascending: false })
          .limit(5)
        const alreadyWarnedUsage = (recentUsageWarning || []).some((r: any) => r.metadata?.status === 'blocked_plan_limit')

        if (alreadyWarnedUsage) {
          console.log(`🔇 Usage limit hit but already warned recently — silent skip for ${msgInfo.phone}`)
          return new Response(JSON.stringify({ success: true, action: 'blocked_silent', transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }

        const limitName = phoneUser.userName || msgInfo.senderName || ''
        const limitTemplate = v2RenderUsageLimitReached({
          name: limitName,
          limit: waLimit,
          planLabel,
        })
        // Gemini-livre por cima do template (fallback automático em caso de falha).
        const limitOut = await runBlockedFreeChat({
          user_message: msgInfo.text || '',
          user_first_name: limitName || null,
          blocked_reason: 'usage_warning',
          plan_label: planLabel || null,
          fallback_text: limitTemplate,
          supabase,
          organization_id: phoneUser.orgId ?? null,
          phone: msgInfo.phone,
          trace_id: crypto.randomUUID(),
        })
        const limitMsg = limitOut.text
        console.log(`🔒 Usage limit reached | Phone: ${msgInfo.phone} | FreeChat: ${limitOut.source}${limitOut.fallback_reason ? `(${limitOut.fallback_reason})` : ''}`)
        await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: limitMsg, kind: 'final_error', messageId: messageId })
        await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || `[${msgInfo.type}]`, limitMsg, msgInfo.type === 'text' ? null : msgInfo.type, { status: 'blocked_plan_limit' }, messageId || undefined)

        // Send usage-limit-reached email (non-blocking, idempotent per resource/month)
        try {
          const period = currentMonthBRT()
          const { data: memberEmails } = await supabase.rpc('get_org_member_emails', { p_org_id: phoneUser.orgId })
          if (memberEmails && memberEmails.length > 0) {
            const ownerEmail = memberEmails[0].email
            await sendAppEmail({
                templateName: 'usage-limit-reached',
                recipientEmail: ownerEmail,
                idempotencyKey: `limit-whatsapp_count-${phoneUser.orgId}-${period}`,
                templateData: { name: phoneUser.userName || '', resource: 'whatsapp_count', limit: waLimit },
              })
          }
        } catch (emailErr) {
          console.error('📧 Failed to send usage-limit email:', emailErr)
        }

        return new Response(JSON.stringify({ success: true, action: 'blocked', blocked_reason: 'usage_limit', reply_message: limitMsg, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
      console.log(`📊 Pre-AI limit check passed: ${currentCount}/${waLimit} credits used`)
    }

    // 5b. Prepare current message — download media with Evolution API + fallback
    const currentMessage: { type: string; text?: string; mediaDataUri?: string; mediaDataUris?: string[]; mediaInputs?: Array<{ seq: number; message_id: string }>; separateTexts?: Array<{ seq: number; text: string }>; originalCaption?: string } = { type: msgInfo.type }
    // I.12d: imagem seguida de texto chega como RELAÇÃO explícita (plano mestre,
    // Parte I). A fila junta no mesmo turno; aqui só preservamos o fato de que
    // o texto veio em MENSAGEM SEPARADA e qual era a legenda real da foto.
    try {
      const tis = Array.isArray((body as any)?.turn_inputs) ? (body as any).turn_inputs : []
      const mediaTi = tis.find((ti: any) => ti?.kind === 'image' || ti?.kind === 'document')
      const textTis = tis.filter((ti: any) => ti?.kind === 'text' && String(ti?.text ?? '').trim())
      if ((String(msgInfo.type) === 'image' || String(msgInfo.type) === 'document') && mediaTi && textTis.length) {
        currentMessage.separateTexts = textTis.map((ti: any) => ({ seq: Number(ti.seq), text: String(ti.text).trim() }))
        currentMessage.originalCaption = String(mediaTi.text ?? '').trim()
      }
    } catch { /* sem turn_inputs: comportamento de sempre */ }

    let mediaFailed = false
    if ((msgInfo.type === 'image' || msgInfo.type === 'audio') && (msgInfo.mediaUrl || msgInfo.rawMessage)) {
      const mediaResult = typeof body.media_data_uri === 'string' && body.consent_media_replay === true
        ? body.media_data_uri : await downloadMedia(msgInfo)
      if (mediaResult) {
        // ─── MEDIA SIZE GUARD: reject base64 > 10MB to prevent token overflow / timeout ───
        const MAX_MEDIA_BASE64_LENGTH = 10 * 1024 * 1024 * 1.37 // ~10MB in base64 chars
        if (mediaResult.length > MAX_MEDIA_BASE64_LENGTH) {
          console.warn(`⚠️ Media too large: ${(mediaResult.length / 1024 / 1024).toFixed(1)}MB base64. Rejecting.`)
          interimTimer.cancel()
          typing.stop()
          const sizeMsg = msgInfo.type === 'audio'
            ? '🎙️ Esse áudio é muito longo para eu processar. Pode gravar um mais curto (até 2 minutos) ou me descrever por texto?'
            : '📸 Essa imagem é muito pesada para eu processar. Pode enviar uma mais leve ou me descrever o conteúdo por texto?'
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: sizeMsg, kind: 'final_error', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, `[${msgInfo.type} - too large]`, sizeMsg, msgInfo.type, { action: 'media_too_large' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'media_too_large', reply_message: sizeMsg, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        currentMessage.mediaDataUri = mediaResult
        if (msgInfo.text) currentMessage.text = msgInfo.text
        // ─── RAJADA: TODAS as mídias do mesmo turno humano ───────────────
        // A quiet window funde a rajada num turno só, mas até aqui apenas a
        // mídia do vencedor era baixada — as demais eram encerradas sem
        // nunca chegar ao modelo (19/08/2026, 4 áudios → 1 lançamento e
        // título inventado). Agora cada input da janela é baixado e todos
        // entram na MESMA passada, na ordem falada.
        try {
          const turnInputs = Array.isArray((body as any)?.turn_inputs) ? (body as any).turn_inputs : []
          const orderedInputs = turnInputs.filter((ti: any) =>
            ti && ti.kind === msgInfo.type && (ti.message_key || ti.media_url))
          if (orderedInputs.length > 1) {
            const uris: string[] = []
            const identities: Array<{ seq: number; message_id: string }> = []
            const winnerMessageId = String(msgInfo.messageKey?.id ?? '')
            for (const ti of orderedInputs) {
              const inputMessageId = String(ti.message_id ?? ti.message_key?.id ?? '')
              const uri = inputMessageId && inputMessageId === winnerMessageId
                ? mediaResult
                : await downloadMedia({
                  ...msgInfo,
                  messageKey: ti.message_key ?? null,
                  mediaUrl: ti.media_url ?? null,
                  instance: ti.instance ?? msgInfo.instance,
                } as any)
              if (uri) uris.push(uri)
              else console.warn('[burst_media_download_failed]', JSON.stringify({ seq: ti.seq, job_id: ti.job_id }))
              if (uri) identities.push({ seq: Number(ti.seq), message_id: inputMessageId })
            }
            if (uris.length > 1) {
              currentMessage.mediaDataUris = uris
              currentMessage.mediaInputs = identities
              console.info('[burst_media_pooled]', JSON.stringify({
                type: msgInfo.type, count: uris.length, expected: orderedInputs.length,
              }))
            }
          }
        } catch (burstErr) {
          console.warn('[burst_media_pool_error]', burstErr instanceof Error ? burstErr.message : String(burstErr))
        }

      } else {
        console.warn('⚠️ All media download methods failed')
        mediaFailed = true
        currentMessage.text = msgInfo.text || `[O usuário enviou uma ${msgInfo.type === 'image' ? 'foto/comprovante' : 'mensagem de áudio'} mas houve falha técnica no download. Peça gentilmente que ele descreva o conteúdo ou envie novamente, sendo simpático e específico sobre o que você precisa saber (valor, categoria, descrição).]`
      }
    } else {
      currentMessage.text = `[MENSAGEM DE TEXTO do usuário - NÃO é áudio nem imagem]: ${msgInfo.text || ''}`
    }

    if ((msgInfo.type === 'image' || msgInfo.type === 'audio') && mediaFailed) {
      // Falha de transporte da mídia não pode transformar legenda/placeholder
      // em nova entrada para o agente legado. Sem bytes, não há interpretação.
      interimTimer.cancel()
      typing.stop()
      const honestText = msgInfo.type === 'audio'
        ? '🎙️ Não consegui baixar esse áudio e não gravei nada. Pode enviar novamente?'
        : '🖼️ Não consegui baixar essa imagem e não gravei nada. Pode enviar novamente?'
      await sendOnceOutbound({
        instance: msgInfo.instance || '',
        phone: msgInfo.phone,
        text: honestText,
        kind: 'final_error',
        messageId,
      })
      await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, msgInfo.text || `[${msgInfo.type}]`, honestText, msgInfo.type, {
        action: 'unified_media_download_failure',
        pipeline: 'unified',
        message_type: msgInfo.type,
      }, messageId || undefined)
      return new Response(JSON.stringify({
        success: true, turn_outcome: 'failed',
        action: 'unified_media_download_failure',
        pipeline: 'unified',
        reply_message: honestText,
      }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    if ((msgInfo.type === 'image' || msgInfo.type === 'audio') && phoneUser.orgId) {
      try {


        // ─── LEAN MULTIMODAL → V3 (gated por família lean: 'lean' ou 'lean_max') ───
        // Em modo lean/lean_max, transcrevemos áudio/imagem com gemini-2.5-flash-lite
        // (~$0.0028/turno) e roteamos pelo V3 como TEXTO. Resultado: mesmo
        // recibo rico (📂 Cat › Sub, 💳 cartão · fatura, 📅 data, alertas) que
        // o caminho de texto. Stable: nada disso roda — segue intocado pelo V2.
        try {
          const costMode = 'unified' as const
          const v3EnabledHere = true
          // Fix lean_max media leak: incluir 'lean_max' no trilho lean-media.
          // Antes: `costMode === 'lean'` deixava lean_max cair no V1 legacy (flash full).
          const isLean = true
          if (isLean && v3EnabledHere && currentMessage.mediaDataUri && GEMINI_API_KEY) {
            console.info('[lean_media_routed]', JSON.stringify({
              cost_mode: costMode, type: msgInfo.type, has_caption: !!msgInfo.text,
            }))
            console.info('[lean_media_v3_attempt]', JSON.stringify({
              phone: msgInfo.phone, type: msgInfo.type, has_caption: !!msgInfo.text,
            }))
            // Trace_id pré-gerado: garante que o custo da mídia entra no
            // MESMO bucket do turno V3 (sem isso, meterAiCost grava usd=0).
            const sharedTraceId = crypto.randomUUID()
            // ─── PR 3: MÍDIA SEMPRE NATIVA — ZERO TRANSCRIÇÃO INTERMEDIÁRIA ───
            // Nem áudio nem imagem são lidos aqui. A mídia crua desce pro V3 e
            // o Stage 0 a entrega na MESMA chamada que classifica:
            //   • áudio  → anexado como `input_audio`
            //   • imagem → extrator estruturado (`items[]` + consolidador de cupom)
            // O caminho antigo transcrevia primeiro e classificava depois: duas
            // chamadas de IA por foto, texto solto e consolidador nunca acionado
            // (era assim que 1 cupom de farmácia virava 4 lançamentos).
            const placeholder = msgInfo.type === 'audio' ? AUDIO_PLACEHOLDER_TEXT : IMAGE_PLACEHOLDER_TEXT
            // Sentinela ÚNICA (mesma constante que o V3 reconhece e remove
            // antes de chamar a IA). String literal duplicada aqui foi o que
            // fazia o placeholder vazar pro usuário.
            const tr = {
              ok: true as const,
              text: (msgInfo.text || '').trim() || placeholder,
              error: null,
              latency_ms: 0,
              tokens_in: null,
              tokens_out: null,
              usd: null,
              model: 'native_one_pass',
            }
            console.info('[lean_media_native_one_pass]', JSON.stringify({
              type: msgInfo.type, has_caption: !!msgInfo.text, trace_id: sharedTraceId,
            }))
            if (tr.ok && tr.text && tr.text.length >= 2) {
              // A legenda crua JÁ é o effectiveText (não há transcript pra
              // concatenar): o Stage 0 recebe legenda + mídia e decide.
              const effectiveText = tr.text

              __turnMark('pre_pipeline', { path: 'media', phone: msgInfo.phone, type: msgInfo.type })
              // Fix null_ratio — expõe trace_id ANTES do pipeline pra que
              // sendTextMessageDetailed dentro do render registre evolution.send.
              ;(globalThis as any).__currentTraceId = sharedTraceId
              const v3Result = await runUnifiedPipeline({
                supabase,
                phone: msgInfo.phone,
                message_type: msgInfo.type as any,
                raw_message: effectiveText,
                message_text: effectiveText,
                // One-pass nativo: NUNCA transcript prévio, sempre a mídia crua
                // — é isso que faz o Stage 0 anexar o áudio / extrair a imagem
                // na mesma chamada que classifica, em vez de reaproveitar texto
                // já degradado.
                media_transcription: undefined,
                media_data_uri: currentMessage.mediaDataUri,
                media_data_uris: currentMessage.mediaDataUris,
                media_inputs: currentMessage.mediaInputs,
                separate_texts: currentMessage.separateTexts,
                original_caption: currentMessage.originalCaption,

                media_url: msgInfo.mediaUrl ?? null,
                organization_id: phoneUser.orgId,
                user_id: phoneUser.userId || undefined,
                workspaces: phoneUser.workspaces,
                user_name: phoneUser.userName || msgInfo.senderName || null,
                raw_payload: body,
                org_type: phoneUser.orgType,
                is_org_owner: phoneUser.isOrgOwner,
                inbound_message_id: messageId,
                burst_more_pending: (body as any)?.burst_more_pending === true,
                // Paridade de citação: áudio e imagem carregam o MESMO alvo
                // que o texto já carregava. Sem estes quatro campos, responder
                // um lançamento com áudio/imagem chegava sem alvo nenhum.
                quoted_text: msgInfo.quotedText ?? null,
                quoted_stanza_id: msgInfo.quotedStanzaId ?? null,
                quoted_from_me: msgInfo.quotedFromMe ?? false,
                edited_message_id: msgInfo.editedMessageId ?? null,
                trace_id: sharedTraceId,
                // PR 2 — propaga o tier REAL. Antes o literal 'lean' apagava
                // o `lean_max` dentro do pipeline (prompt slim nunca ligava).
                cost_mode: costMode,
                on_ai_failure: buildAiFailureCallback({
                  instance: msgInfo.instance || '',
                  phone: msgInfo.phone,
                  messageId: messageId,
                }),
                whatsapp_limit: waLimit,
              })
              if (v3Result.retryable) {
                interimTimer.cancel()
                typing.stop()
                return new Response(JSON.stringify({
                  success: false,
                  processing_success: false,
                  retryable: true,
                  error: v3Result.short_circuit_stage,
                  trace_id: v3Result.trace_id,
                  pipeline: 'unified',
                }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
              }
              __turnMark('post_pipeline', { trace_id: v3Result.trace_id, stage: v3Result.short_circuit_stage, passthrough: v3Result.passthrough, path: 'media' })
              console.info('[lean_media_v3_result]', JSON.stringify({
                trace_id: v3Result.trace_id,
                type: msgInfo.type,
                stage: v3Result.short_circuit_stage || null,
                passthrough: v3Result.passthrough,
                has_reply: !!v3Result.reply_text,
              }))
              // Telemetria: marca no whatsapp_traces se o interim foi enviado.
              if (v3Result.trace_id) {
                supabase.from('whatsapp_traces')
                  .update({ interim_fired: interimTimer.wasFired() })
                  .eq('trace_id', v3Result.trace_id)
                  .then(() => {}, () => {})
              }
              // I.60 — Uma rajada, uma resposta. Com mais mídias do mesmo telefone
              // na fila, o turno grava mas NÃO manda o recibo; a última mídia
              // manda um resumo único com os fatos gravados na rajada.
              const __burstMorePending = (body as any)?.burst_more_pending === true
              let __burstHeldRows: Array<{ id: string; metadata: any; content?: string | null }> = []
              if (!v3Result.passthrough && v3Result.reply_text) {
                try { __burstHeldRows = await loadHeldBurstTurns(supabase, msgInfo.phone) } catch { __burstHeldRows = [] }
              }
              if (!v3Result.passthrough && v3Result.reply_text && __burstMorePending) {
                interimTimer.cancel(); typing.stop()
                let firstNoticeSent = (body as any)?.burst_notice_sent === true
                if (__burstHeldRows.length === 0 && !firstNoticeSent) {
                  const ack = await deliverReplyWithFallback({
                    instance: msgInfo.instance || '', phone: msgInfo.phone,
                    primaryReply: BURST_FIRST_NOTICE, fallbackReply: null,
                    turnKey: `burst:${messageId || v3Result.trace_id}`,
                  })
                  firstNoticeSent = ack.delivered
                }
                const heldMeta = (v3Result.metadata ?? {}) as Record<string, unknown>
                await supabase.from('whatsapp_conversations').insert([
                  { phone: msgInfo.phone, organization_id: phoneUser.orgId, role: 'assistant', content: v3Result.reply_text, media_type: 'text',
                    metadata: { ...heldMeta, burst_held: true, burst_first_notice: firstNoticeSent, action: 'media_burst_held',
                      trace_id: v3Result.trace_id, stage: v3Result.short_circuit_stage, delivered: false,
                      ...(messageId ? { inbound_message_id: messageId } : {}) } },
                ]).then(() => {}, (e: unknown) => console.warn('[burst_held_save_failed]', String(e)))
                console.info('[burst_held]', JSON.stringify({ phone_tail: msgInfo.phone.slice(-4), trace_id: v3Result.trace_id, held_before: __burstHeldRows.length }))
                return new Response(JSON.stringify({
                  success: true, processing_success: true, action: 'media_burst_held', pipeline: 'unified',
                  trace_id: v3Result.trace_id, stage: v3Result.short_circuit_stage, delivery_deferred: false,
                }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
              }
              if (!v3Result.passthrough && v3Result.reply_text && __burstHeldRows.length > 0) {
                const okStage = (st: unknown) => typeof st === 'string' && /commit_success|registered|success/.test(st)
                const allMeta = [...__burstHeldRows.map((r) => r.metadata ?? {}), (v3Result.metadata ?? {}) as any]
                const stages = [...__burstHeldRows.map((r) => r.metadata?.stage), v3Result.short_circuit_stage]
                const refs = allMeta.flatMap((m: any) => Array.isArray(m?.entry_refs) ? m.entry_refs : [])
                // I.62 — pergunta "fatura ou compra?" não é falha: fica pendente e precisa chegar,
                // mas só se ainda estiver viva no banco (nunca mandar pergunta morta).
                const isQuestion = (st: unknown) => st === 'invoice_choice_asked'
                const liveChoice = await closeInvoiceChoiceBurst(supabase, msgInfo.phone, phoneUser.orgId).catch(() => null)
                const pendingQuestion = stages.some(isQuestion) && liveChoice
                  ? buildInvoiceChoiceQuestion(slotLineCount(liveChoice)) : null
                // Rajada mista: consulta, conversa, agenda ou edição sem gravação têm
                // resposta própria — não é falha e não pode ser engolida pelo resumo.
                const isOwnReply = (st: unknown) => typeof st === 'string'
                  && /^(query_success|conversation|agenda|undo_success|undo_nothing_to_revert|clarification|edit_field_question|edit_nothing_changed|edit_already_applied|app_only_redirect)$/.test(st)
                const ownReplies = stages.map((st, i) => isOwnReply(st)
                  ? (i === __burstHeldRows.length ? String(v3Result.reply_text ?? '') : String(__burstHeldRows[i]?.content ?? ''))
                  : '').filter(Boolean)
                const notFailure = (st: unknown) => okStage(st) || isQuestion(st) || isOwnReply(st)
                const facts = await computeBurstFacts(supabase, refs, stages.length, stages.filter((st) => !notFailure(st)).length, phoneUser.orgId)
                // Qual foto falhou: posição na rajada + primeira loja da leitura salva.
                try {
                  const failedIdx = stages.map((st, i) => (notFailure(st) ? -1 : i)).filter((i) => i >= 0)
                  const traces = failedIdx.map((i) => String(allMeta[i]?.trace_id ?? '')).filter(Boolean)
                  const { data: arts } = traces.length
                    ? await supabase.from('whatsapp_turn_artifacts').select('trace_id, extracted').in('trace_id', traces)
                    : { data: [] as any[] }
                  facts.failedDetails = failedIdx.map((i) => {
                    const art = (arts ?? []).find((a: any) => a.trace_id === allMeta[i]?.trace_id)
                    const op = art?.extracted?.plan?.operations?.[0]
                    const store = String(op?.description_source_span || op?.description || '').trim().slice(0, 32)
                    return { position: i + 1, firstStore: store || null }
                  })
                } catch { /* resumo segue sem o detalhe */ }
                const savedCount = facts.expenses + facts.incomes + (facts.credits ?? 0)
                const nothingSaved = savedCount === 0
                const summary = nothingSaved && facts.failed === 0 && (pendingQuestion || ownReplies.length)
                  ? null
                  : nothingSaved && facts.failed > 0 && (pendingQuestion || ownReplies.length)
                    ? burstFailedOnlyNotice(facts)
                    : renderBurstSummary(facts, phoneUser.userName || null)
                ;(v3Result as any).reply_text = [summary, ...ownReplies, pendingQuestion].filter(Boolean).join('\n\n')
                ;(v3Result as any).separate_notices = []
                await markBurstSummarized(supabase, __burstHeldRows)
                console.info('[burst_summary]', JSON.stringify({ phone_tail: msgInfo.phone.slice(-4), media: facts.media, failed: facts.failed, saved: facts.expenses + facts.incomes }))
              }
              if (!v3Result.passthrough && v3Result.reply_text) {
                interimTimer.cancel(); typing.stop()
                const __preSendT0 = Date.now()
                try {
                  const { mark: __mk } = await import('../_shared/observability/mark.ts')
                  __mk({ trace_id: v3Result.trace_id ?? null } as any, 'pre_render_gap', { latency_ms: 0, note: 'v3_media_pre_deliver' })
                } catch { /* noop */ }
                const delivery = await deliverReplyWithFallback({
                  instance: msgInfo.instance || '',
                  phone: msgInfo.phone,
                  primaryReply: v3Result.reply_text,
                  fallbackReply: null,
                  turnKey: messageId || v3Result.trace_id || null,
                quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)),
                  skipContentDedup: Boolean((body as any)?.force_dedup_bypass) || Boolean(v3Result.short_circuit_stage?.startsWith('atomic_commit_success')),
                })
                try {
                  const { mark: __mk } = await import('../_shared/observability/mark.ts')
                  __mk({ trace_id: v3Result.trace_id ?? null } as any, 'post_render_before_send', {
                    latency_ms: Date.now() - __preSendT0,
                    delivered: delivery.delivered,
                    used_fallback: delivery.usedFallback,
                    path: 'v3_media',
                  })
                } catch { /* noop */ }
                await saveConversation(
                  supabase,
                  msgInfo.phone,
                  phoneUser.orgId,
                  // `tr.text` JÁ é a legenda (ou a sentinela). Concatenar com
                  // `msgInfo.text` gravava a legenda DUAS vezes no histórico
                  // ("...nunbankPagamento da fatura da nunbank").
                  (msgInfo.text || tr.text || `[${msgInfo.type}]`).trim(),

                  delivery.deliveredText,
                  msgInfo.type,
                  {
                    // Paridade com o caminho de texto: sem espalhar o metadata
                    // do pipeline, `entry_refs` some e a citação do recibo de
                    // mídia perde o alvo (o modelo recebe a palavra solta).
                    ...(v3Result.metadata as Record<string, unknown>),
                    ...(messageId ? { inbound_message_id: messageId, outbound_quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)) } : {}),
                    inbound_from_me: Boolean(msgInfo.fromMe),
                    ...(Array.isArray((body as any)?.merged_message_ids) && (body as any).merged_message_ids.length
                      ? { merged_message_ids: (body as any).merged_message_ids }
                      : {}),
                    action: 'media_v3_lean_short_circuit',

                    trace_id: v3Result.trace_id,
                    stage: v3Result.short_circuit_stage,
                    delivery_success: delivery.delivered,
                    delivery_error: delivery.delivered ? null : (delivery.failureReason ?? 'unknown'),
                    instance: msgInfo.instance || null,
                    message_type: msgInfo.type,
                    lean_transcript: tr.text.slice(0, 500),
                    transcribe_usd: tr.usd ?? null,
                    transcribe_tokens_in: tr.tokens_in ?? null,
                    transcribe_tokens_out: tr.tokens_out ?? null,
                    transcribe_model: tr.model,
                  },
                  messageId || undefined,
                  delivery.delivered,
                )
                const separateDelivered = await deliverAndRecordSeparateNotices({
                  supabase,
                  instance: msgInfo.instance || '',
                  phone: msgInfo.phone,
                  organizationId: phoneUser.orgId,
                  primaryDelivered: delivery.delivered,
                  primaryReply: delivery.deliveredText,
                  notices: v3Result.separate_notices,
                  traceId: v3Result.trace_id,
                  stage: v3Result.short_circuit_stage,
                  messageType: msgInfo.type,
                })
                return new Response(JSON.stringify({
                  ...buildProcessingResponse({
                    action: 'media_v3_lean_short_circuit',
                    pipeline: 'unified',
                    trace_id: v3Result.trace_id,
                    stage: v3Result.short_circuit_stage,
                    reply_message: delivery.deliveredText,
                    transaction_id: null,
                    delivery,
                    processing_success: !v3Result.retryable,
                  }),
                  ...(separateDelivered.length ? { separate_notices: separateDelivered } : {}),
                }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
              }
              // O pipeline unificado é terminal: passthrough NUNCA abre V2.
              const v3IntentType = (v3Result.metadata as any)?.v3_passthrough_intent_type ?? null
              const v3PassReason = (v3Result.metadata as any)?.v3_passthrough_reason ?? null
              {
                console.warn('[lean_v2_multimodal_blocked]', JSON.stringify({
                  trace_id: v3Result.trace_id, type: msgInfo.type,
                  reason: 'v3_passthrough_in_lean',
                  intent_type: v3IntentType, passthrough_reason: v3PassReason,
                }))
                interimTimer.cancel(); typing.stop()
                const honestText = msgInfo.type === 'audio'
                  ? '🎙️ Não consegui processar esse áudio agora. Pode me mandar por texto o que você quer registrar?'
                  : '📸 Não consegui ler essa imagem. Pode me descrever em texto o lançamento (descrição + valor)?'
                await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: honestText, kind: 'final_error', messageId: messageId })
                await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, `[${msgInfo.type}]`, honestText, msgInfo.type, { action: 'lean_media_v3_passthrough_blocked', trace_id: v3Result.trace_id }, messageId || undefined)
                return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'lean_media_v3_passthrough_blocked', reply_message: honestText, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
              }

            } else {
              // Transcrição falhou em LEAN → resposta honesta, sem cair no V2 multimodal.
              const fk = (tr as any).failure_kind || 'unknown'
              console.warn('[lean_media_blocked_v2_fallback]', JSON.stringify({
                type: msgInfo.type, failure_kind: fk, retry_count: (tr as any).retry_count ?? 0,
              }))
              interimTimer.cancel(); typing.stop()
              const honestText = pickHonestLeanMediaReply(msgInfo.type, fk)
              await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: honestText, kind: 'final_error', messageId: messageId })
              await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, `[${msgInfo.type}]`, honestText, msgInfo.type, { action: 'lean_media_honest_decline', failure_kind: fk }, messageId || undefined)
              return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'lean_media_honest_decline', failure_kind: fk, reply_message: honestText, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
            }
          }
        } catch (leanErr) {
          console.warn('[unified_media] error:',
            leanErr instanceof Error ? leanErr.message : leanErr)
          interimTimer.cancel(); typing.stop()
          const honestText = pickHonestLeanMediaReply(msgInfo.type, 'network_error')
          await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: honestText, kind: 'final_error', messageId: messageId })
          await saveConversation(supabase, msgInfo.phone, phoneUser.orgId, `[${msgInfo.type}]`, honestText, msgInfo.type, { action: 'unified_media_exception_decline' }, messageId || undefined)
          return new Response(JSON.stringify({ success: true, turn_outcome: 'failed', action: 'unified_media_exception_decline', reply_message: honestText, transaction_id: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
        }
        // Rota V2 multimodal REMOVIDA (higienização NLP-first, 08/08/2026):
        // zero turnos V2 em 30 dias e o Stage 0 do V3 é multimodal nativo.

      } catch (mediaV2Err) {
        console.warn('[media_v2] error, falling back to legacy:', mediaV2Err instanceof Error ? mediaV2Err.message : mediaV2Err)
      }
    }

    // 5c. Load classification_rules, custom categories, credit cards, budgets, goals for the org
    let classificationRules: Array<{ keyword: string; categoria: string; subcategoria: string | null; fornecedor: string | null; apelido: string | null; tipo: string; tipo_aprendido?: string | null; correction_count?: number }> = []
    let customCategories: Array<{ nome: string }> = []
    let customSubcategories: Array<{ nome: string; categoria: string }> = []
    let creditCards: Array<{ id: string; name: string; brand: string; last_four_digits: string | null; closing_day: number; due_day: number; credit_limit: number }> = []
    let budgets: Array<{ category: string; monthly_limit: number; subcategoria: string | null }> = []
    let goals: Array<{ title: string; target_amount: number; current_amount: number; is_completed: boolean }> = []
    let budgetSpending: Record<string, number> = {}
    let cardUsage: Record<string, { name: string; used: number; limit: number }> = {}
    let orgCustomCatNames: string[] = []
    let orgCustomSubs: Array<{categoria: string, nome: string}> = []
    if (phoneUser.orgId) {
      // Initialize category maps from DB (single source of truth)
      await initCategoryMaps(supabase, phoneUser.orgId)

      const currentMonthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0]
      const currentMonthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).toISOString().split('T')[0]
      const currentMonthYear = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`

      const [rulesRes, catsRes, subsRes, cardsRes, budgetsRes, goalsRes, expensesRes] = await Promise.all([
        supabase.from('classification_rules').select('keyword, categoria, subcategoria, fornecedor, apelido, tipo, tipo_aprendido, correction_count').eq('organization_id', phoneUser.orgId),
        supabase.from('categorias').select('nome').eq('organization_id', phoneUser.orgId),
        supabase.from('subcategorias').select('nome, categoria').eq('organization_id', phoneUser.orgId),
        supabase.from('credit_cards').select('id, name, brand, last_four_digits, closing_day, due_day, credit_limit').eq('organization_id', phoneUser.orgId).eq('is_active', true),
        supabase.from('budgets').select('category, monthly_limit, subcategoria').eq('organization_id', phoneUser.orgId).eq('month_year', currentMonthYear),
        supabase.from('goals').select('title, target_amount, current_amount, is_completed').eq('organization_id', phoneUser.orgId).eq('is_completed', false),
        supabase.from('contas_pagar').select('valor, categoria, subcategoria, credit_card_id').eq('organization_id', phoneUser.orgId).in('status', ['pago', 'pendente']).gte('data_vencimento', currentMonthStart).lte('data_vencimento', currentMonthEnd),
      ])
      classificationRules = rulesRes.data || []
      customCategories = catsRes.data || []
      customSubcategories = subsRes.data || []
      orgCustomCatNames = customCategories.map((c: any) => c.nome)
      orgCustomSubs = customSubcategories.map((s: any) => ({ categoria: s.categoria, nome: s.nome }))
      creditCards = cardsRes.data || []
      budgets = budgetsRes.data || []
      goals = goalsRes.data || []

      // Compute budget spending per category (and category::subcategoria composite keys)
      const allExpenses = expensesRes.data || []
      for (const exp of allExpenses) {
        const rawCat = exp.categoria || 'outros'
        const cat = normalizeCategory(rawCat, orgCustomCatNames)
        budgetSpending[cat] = (budgetSpending[cat] || 0) + Number(exp.valor)
        // Also aggregate by composite key for subcategory budgets
        if (exp.subcategoria) {
          const compositeKey = `${cat}::${exp.subcategoria}`
          budgetSpending[compositeKey] = (budgetSpending[compositeKey] || 0) + Number(exp.valor)
        }
      }

      // Compute card usage
      for (const card of creditCards) {
        const cardExpenses = allExpenses.filter((e: any) => e.credit_card_id === card.id)
        const used = cardExpenses.reduce((s: number, e: any) => s + Number(e.valor), 0)
        cardUsage[card.id] = { name: card.name, used, limit: Number(card.credit_limit) }
      }

      if (classificationRules.length > 0) console.log(`📏 Loaded ${classificationRules.length} classification rules`)
      if (customCategories.length > 0) console.log(`🏷️ Loaded ${customCategories.length} custom categories`)
      if (customSubcategories.length > 0) console.log(`🏷️ Loaded ${customSubcategories.length} custom subcategories`)
      if (creditCards.length > 0) console.log(`💳 Loaded ${creditCards.length} credit cards`)
      if (budgets.length > 0) console.log(`📊 Loaded ${budgets.length} budgets`)
      if (goals.length > 0) console.log(`🎯 Loaded ${goals.length} active goals`)
    }

    // 5.5. PRE-FILTER: When message mentions fatura/cartão, exclude income-type rules
    const INCOME_CATEGORIES = new Set(['recebimento', 'receita', 'salario', 'salário', 'freelance', 'renda', 'investimento'])
    const preFilterText = (msgInfo.text || '').toLowerCase()
    const isFaturaContext = /fatura|cartão|cartao|cart[aã]o/.test(preFilterText)
    let filteredRules = classificationRules
    if (isFaturaContext && classificationRules.length > 0) {
      filteredRules = classificationRules.filter((r: any) => !INCOME_CATEGORIES.has((r.categoria || '').toLowerCase()))
      if (filteredRules.length !== classificationRules.length) {
        console.log(`🔧 PRE-FILTER: Removed ${classificationRules.length - filteredRules.length} income rules (fatura/cartão context)`)
      }
    }

    // 6. Call Gemini agent — with fallback for media errors
    let aiResult: any
    try {
      const userNameForAI = phoneUser.userName || msgInfo.senderName || null
      const firstNameForAI = (userNameForAI || '').split(/\s+/)[0] || ''
      const nameContext = userNameForAI
        ? `Usuário: ${userNameForAI}.`
        : ''

      // ── AXIA RECEPTION CONTEXT (replaces fragile greeting regex) ─────────────
      // Detecta primeira interação + estado de trial e injeta regras blindadas
      // pra IA cobrir QUALQUER mensagem conversacional ("oi", "blz?", "voltei",
      // "tudo bem?", "o que você faz?") com tom Axia personalizado.
      let axiaReceptionBlock = ''
      try {
        const { count: convoCount } = await supabase
          .from('whatsapp_conversations')
          .select('id', { count: 'exact', head: true })
          .eq('phone', msgInfo.phone)
          .eq('organization_id', phoneUser.orgId)
          .eq('role', 'user')
        const isFirstContactAI = (convoCount || 0) <= 1

        let trialLineAI = ''
        const planStatusAI = (phoneUser.planStatus || '').toLowerCase()
        const isTrialAI = planStatusAI === 'trial' || planStatusAI === 'trialing'
        if (isTrialAI && phoneUser.orgId) {
          const { data: orgRowAI } = await supabase
            .from('organizations')
            .select('trial_expires_at')
            .eq('id', phoneUser.orgId)
            .maybeSingle()
          if (orgRowAI?.trial_expires_at) {
            const d = new Date(orgRowAI.trial_expires_at)
            const dd = String(d.getDate()).padStart(2, '0')
            const mm = String(d.getMonth() + 1).padStart(2, '0')
            const daysLeft = Math.max(0, Math.ceil((d.getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
            trialLineAI = `Trial até ${dd}/${mm} (${daysLeft} dia${daysLeft === 1 ? '' : 's'} restante${daysLeft === 1 ? '' : 's'}).`
          }
        }

        const userCtxLines = [
          `<USER_CONTEXT>`,
          `Nome: ${userNameForAI || '(desconhecido)'}${firstNameForAI ? ` | Primeiro nome: ${firstNameForAI}` : ''}`,
          `Plano: ${phoneUser.planStatus || 'desconhecido'}${isTrialAI ? ' (em trial)' : ''}`,
          `Primeira interação no WhatsApp? ${isFirstContactAI ? 'SIM' : 'não'}`,
          trialLineAI ? trialLineAI : '',
          `</USER_CONTEXT>`,
        ].filter(Boolean).join('\n')

        // Templates obrigatórios — FONTE ÚNICA: render.ts do pipeline v2.
        // Não escrever templates inline aqui — qualquer ajuste vai pro render.ts.
        const trialEndsLabelAI = trialLineAI?.match(/at[ée] (\d{2}\/\d{2})/)?.[1] || ''
        const firstContactTemplate = v2RenderFirstContact(firstNameForAI)
        const returningPaidTemplate = v2RenderReturning({ name: firstNameForAI, isTrial: false })
        const returningTrialTemplate = v2RenderReturning({
          name: firstNameForAI,
          isTrial: true,
          trialEndsLabel: trialEndsLabelAI,
        })

        axiaReceptionBlock = `${userCtxLines}

<AXIA_RECEPTION_RULES>
SE a mensagem do usuário NÃO contém intenção financeira clara
(NÃO é registro de gasto/receita, NÃO é pergunta sobre saldo/meta/fatura/orçamento/cartão,
NÃO é número de menu, NÃO é correção/edição), então é uma mensagem CONVERSACIONAL
(saudação, "oi", "blz?", "voltei", "sumi", "tudo bem?", "tô aqui", "fala comigo", "me ajuda",
"o que você faz?", "como funciona?", "alô", "?", emoji solto, etc.).

Nesse caso você DEVE responder com action="conversation" usando EXATAMENTE um dos templates
abaixo (escolha pelo <USER_CONTEXT>):

▶ Se "Primeira interação no WhatsApp? SIM" → use o template PRIMEIRA INTERAÇÃO.
▶ Senão, se Plano é trial/trialing → use o template RETORNO TRIAL.
▶ Senão (plano pago ativo) → use o template RETORNO PAGO.

PRIMEIRA INTERAÇÃO (texto exato):
"""
${firstContactTemplate}
"""

RETORNO PAGO (texto exato):
"""
${returningPaidTemplate}
"""

RETORNO TRIAL (texto exato):
"""
${returningTrialTemplate}
"""

REGRAS BLINDADAS:
- NUNCA responda "Como posso te ajudar?" / "Em que posso ajudar?" / "Olá! Como posso..." genérico.
- SEMPRE use o primeiro nome do <USER_CONTEXT> quando disponível.
- SEMPRE em PT-BR, tom Nubank: claro, próximo, sem rebuscar, sem emoji facial.
- Se a mensagem TEM intenção financeira (valor, categoria, pergunta de saldo, número de menu, etc.)
  IGNORE este bloco e siga as outras regras (P1-P5 / FERRAMENTAS).
- Pequenas variações de palavra são OK (acrescentar contração, ajustar pontuação),
  MAS mantenha a estrutura, os emojis e a chamada-pra-ação dos templates.
</AXIA_RECEPTION_RULES>`
      } catch (recErr) {
        console.warn(`⚠️ axiaReceptionBlock failed: ${(recErr as Error).message}`)
      }

      // Compact context: consolidate all org-specific data into ONE system message
      const contextParts: string[] = []
      if (axiaReceptionBlock) contextParts.push(axiaReceptionBlock)
      if (nameContext) contextParts.push(nameContext)
      if (filteredRules.length > 0) {
        contextParts.push(`REGRAS: ${filteredRules.map((r: any) => `"${r.keyword}"→${r.categoria}${r.subcategoria ? '/' + r.subcategoria : ''}`).join('; ')}`)
      }
      if (customCategories.length > 0) {
        contextParts.push(`CATEGORIAS CUSTOMIZADAS DO USUÁRIO (retorne o NOME EXATO no campo category): ${customCategories.map(c => c.nome).join(', ')}`)
      }
      if (customSubcategories.length > 0) {
        const grouped = customSubcategories.reduce((acc: Record<string, string[]>, s) => { (acc[s.categoria] = acc[s.categoria] || []).push(s.nome); return acc; }, {})
        contextParts.push(`SUBCATEGORIAS CUSTOMIZADAS DO USUÁRIO (retorne o NOME EXATO no campo subcategory): ${Object.entries(grouped).map(([cat, subs]) => `${cat}:${(subs as string[]).join(',')}`).join('; ')}`)
      }
      if (creditCards.length > 0) {
        contextParts.push(`CARTÕES: ${creditCards.map(c => `${c.name}(${c.brand}${c.last_four_digits ? ' ' + c.last_four_digits : ''}, fecha dia ${c.closing_day}, vence dia ${c.due_day})`).join(', ')}`)
      }
      // Inject budget status (with subcategory support)
      if (budgets.length > 0) {
        const budgetStatus = budgets.map(b => {
          const normBudgetCat = normalizeCategory(b.category, orgCustomCatNames)
          const budgetKey = b.subcategoria ? `${normBudgetCat}::${b.subcategoria}` : normBudgetCat
          const spent = budgetSpending[budgetKey] || 0
          const pct = b.monthly_limit > 0 ? Math.round((spent / b.monthly_limit) * 100) : 0
          const warn = pct >= 90 ? '🔴' : pct >= 80 ? '⚠️' : '✅'
          const label = b.subcategoria ? `${displayCategory(b.category)} > ${b.subcategoria}` : displayCategory(b.category)
          return `${label} R$${spent.toFixed(0)}/R$${b.monthly_limit.toFixed(0)}(${pct}%${warn})`
        }).join(', ')
        contextParts.push(`ORÇAMENTOS: ${budgetStatus}`)
      }
      // Inject card usage
      const cardsWithUsage = Object.values(cardUsage).filter(c => c.limit > 0)
      if (cardsWithUsage.length > 0) {
        const cardStatus = cardsWithUsage.map(c => {
          const pct = Math.round((c.used / c.limit) * 100)
          const warn = pct >= 90 ? '🔴' : pct >= 80 ? '⚠️' : '✅'
          return `${c.name} R$${c.used.toFixed(0)}/R$${c.limit.toFixed(0)}(${pct}%${warn})`
        }).join(', ')
        contextParts.push(`USO CARTÕES: ${cardStatus}`)
      }
      // Inject goals progress
      if (goals.length > 0) {
        const goalsStatus = goals.slice(0, 5).map(g => {
          const pct = g.target_amount > 0 ? Math.round((Number(g.current_amount) / Number(g.target_amount)) * 100) : 0
          return `${g.title} ${pct}%`
        }).join(', ')
        contextParts.push(`METAS: ${goalsStatus}`)
      }
      contextParts.push(`NOTA: "saldo" = valores efetivamente pagos/recebidos. "resumo mensal" = todos os compromissos (pagos + pendentes). Se o usuário perguntar do saldo, explique que inclui apenas o que já foi pago.`)
      // Detect text follow-up after a recent receipt/register — inject context for AI
      if (msgInfo.type === 'text' && history.length > 0) {
        const lastAssistantInHistory = [...history].reverse().find(h => h.role === 'assistant' || h.role === 'model')
        const lastHistoryMeta = (lastAssistantInHistory as any)?.metadata || {}
        const lastHistoryCreatedAt = (lastAssistantInHistory as any)?.created_at || lastAssistantInHistory?.content?.match(/\d{4}-\d{2}-\d{2}T/)?.[0]
        const isRecentRegister = (lastHistoryMeta.action === 'register' || lastHistoryMeta.action === 'register_multiple')
          && lastAssistantInHistory
          && (lastAssistantInHistory as any)?.created_at
          && (Date.now() - new Date((lastAssistantInHistory as any).created_at).getTime()) < 120_000
        const currentMsgHasNumber = /\d+[.,]?\d*/.test(msgInfo.text || '')

        if (isRecentRegister && !currentMsgHasNumber) {
          const contextPrefix = `[CONTEXTO IMPORTANTE: Acabei de registrar um lançamento (${lastHistoryMeta.amount ? 'R$' + lastHistoryMeta.amount : 'valor registrado'}${lastHistoryMeta.category ? ' em ' + lastHistoryMeta.category : ''}). A mensagem a seguir é uma INSTRUÇÃO COMPLEMENTAR sobre esse lançamento recente. Use edit_last_entry se precisar alterar categoria, descrição ou outro campo. NÃO peça esclarecimentos desnecessários.]`
          currentMessage.text = `${contextPrefix}\n${currentMessage.text}`
          console.log(`📌 Injected follow-up context: recent register detected (action=${lastHistoryMeta.action}, amount=${lastHistoryMeta.amount})`)
        }
      }

      const enrichedHistory = contextParts.length > 0
        ? [{ role: 'system', content: contextParts.join(' | ') }, ...history]
        : history
      aiResult = await callGeminiAgent(GEMINI_API_KEY, enrichedHistory, currentMessage, supabase, phoneUser.orgId, msgInfo.phone, phoneUser.userId, orgCustomCatNames, orgCustomSubs)
    } catch (aiErr) {
      const errMsg = aiErr instanceof Error ? aiErr.message : String(aiErr)
      console.warn(`⚠️ AI call failed: ${errMsg}`)
      if (currentMessage.mediaDataUri) {
        // PR-2 (2026-07-20): swap gemini-2.5-pro → gemini-3-flash-preview em
        // ambos retries (áudio + imagem). O 2.5-pro é proibido pela regra
        // AI Model Cost Floor; 3-flash-preview é multimodal e paridade V3.
        if (currentMessage.type === 'audio') {
          try {
            console.log('🔄 Audio failed on flash — retrying with gemini-3-flash-preview (keeping audio)...')
            aiResult = await callGeminiAgent(GEMINI_API_KEY, history, currentMessage, supabase, phoneUser.orgId, msgInfo.phone, phoneUser.userId, orgCustomCatNames, orgCustomSubs, 'google/gemini-3-flash-preview')
          } catch (proErr) {
            const proErrMsg = proErr instanceof Error ? proErr.message : String(proErr)
            console.warn(`⚠️ Audio retry on gemini-3-flash-preview also failed: ${proErrMsg} — degrading to text fallback`)
            currentMessage.mediaDataUri = undefined
            currentMessage.text = msgInfo.text || `[O áudio não pôde ser processado pela IA dessa vez (falha técnica de infra). Peça gentilmente que o usuário envie de novo ou descreva em texto o que queria registrar — valor, categoria e descrição. Seja breve, simpático e honesto.]`
            aiResult = await callGeminiAgent(GEMINI_API_KEY, history, currentMessage, supabase, phoneUser.orgId, msgInfo.phone, phoneUser.userId, orgCustomCatNames, orgCustomSubs)
          }
        } else {
          try {
            console.log('🔄 Image failed on flash — retrying with gemini-3-flash-preview (keeping image)...')
            aiResult = await callGeminiAgent(GEMINI_API_KEY, history, currentMessage, supabase, phoneUser.orgId, msgInfo.phone, phoneUser.userId, orgCustomCatNames, orgCustomSubs, 'google/gemini-3-flash-preview')
          } catch (imageProErr) {
            const imageProErrMsg = imageProErr instanceof Error ? imageProErr.message : String(imageProErr)
            console.warn(`⚠️ Image retry on gemini-3-flash-preview also failed: ${imageProErrMsg} — returning image-specific fallback`)
            aiResult = {
              action: 'conversation',
              type: 'expense',
              amount: 0,
              category: 'outros',
              confidence_score: 0,
              reasoning: 'image_processing_failed',
              media_transcription: msgInfo.text || '',
              reply_message: renderImageProcessingFallback({ kind: 'processing_failed' }),
            }
          }
        }
      } else {
        throw aiErr
      }
    }
    console.log(`🤖 AI decision: action=${aiResult.action}, type=${aiResult.type || 'expense'}, amount=${aiResult.amount || 0}, confidence=${aiResult.confidence_score || 0}, reasoning="${(aiResult.reasoning || '').substring(0, 80)}", tokens=${aiResult.tokens_used || 0}`)

    // ─── DETERMINISTIC SANITY CHECK (safety net behind AI reasoning) ───
    try {
      const sanity = sanityCheckClassification(msgInfo.text || '', aiResult)
      if (sanity.flipped) {
        console.warn(`🛡️ SANITY FLIP: ${sanity.reason}. New type=${aiResult.type}, action=${aiResult.action}`)
        if (aiResult.type === 'income' && aiResult.category && FALLBACK_CATEGORY_TYPES[aiResult.category] === 'pagar') {
          console.warn(`🛡️ Forcing income category: ${aiResult.category} → outros_receita`)
          aiResult.category = 'outros_receita'
        }
        // Persist the flip as a learned rule so future messages respect it
        if (phoneUser.orgId && phoneUser.userId) {
          const flipTipo: 'pagar' | 'receber' = aiResult.type === 'income' ? 'receber' : 'pagar'
          await learnTypeCorrectionSql(
            supabase,
            aiResult.fornecedor || null,
            aiResult.description || msgInfo.text || null,
            flipTipo,
            phoneUser.orgId,
            phoneUser.userId,
            aiResult.category || null,
            aiResult.subcategory || null,
          )
        }
      }
    } catch (sanityErr) {
      console.warn('🛡️ Sanity check error (non-fatal):', sanityErr instanceof Error ? sanityErr.message : sanityErr)
    }

    // ─── LOW CONFIDENCE → ASK CONFIRMATION INSTEAD OF SILENT REGISTER ──
    try {
      const isRegisterAction = aiResult.action === 'register' || aiResult.action === 'register_income' || aiResult.action === 'register_multiple'
      const conf = typeof aiResult.confidence_score === 'number' ? aiResult.confidence_score : 1
      const hasAmount = (aiResult.amount || 0) > 0
      const msgText = msgInfo.text || ''
      const hasNum = /\d+[.,]?\d*/.test(msgText)
      if (isRegisterAction && hasAmount && hasNum && conf >= 0.4 && conf < 0.85) {
        const tipoLabel = aiResult.type === 'income' ? 'receita' : 'despesa'
        const tipoEmoji = aiResult.type === 'income' ? '💰' : '💸'
        const valorFmt = (aiResult.amount as number).toFixed(2).replace('.', ',')
        const catDisplay = displayCategory(aiResult.category || 'outros')
        const reasoningHint = aiResult.reasoning ? ` _(${aiResult.reasoning})_` : ''
        console.log(`❓ LOW CONFIDENCE (${conf}) → asking confirmation`)
        aiResult._pendingTransaction = {
          amount: aiResult.amount,
          description: aiResult.description,
          category: aiResult.category,
          subcategory: aiResult.subcategory,
          date: aiResult.date,
          type: aiResult.type || 'expense',
          credit_card_name: aiResult.credit_card_name || null,
          parcela_atual: aiResult.parcela_atual || null,
          total_parcelas: aiResult.total_parcelas || null,
          valor_mode: aiResult.valor_mode || 'total',
          fornecedor: aiResult.fornecedor || null,
        }
        aiResult.action = 'ask_clarification'
        aiResult.reply_message = `${tipoEmoji} Entendi como *${tipoLabel}* de R$${valorFmt} em *${catDisplay}*.${reasoningHint}\n\nConfirma?\n*[S]* Sim, é isso\n*[N]* Não — é o contrário (${tipoLabel === 'receita' ? 'despesa' : 'receita'})`
      }
    } catch (confErr) {
      console.warn('❓ Confidence threshold check error (non-fatal):', confErr instanceof Error ? confErr.message : confErr)
    }

    // ─── DYNAMIC TOKEN-BASED USAGE COUNTING (post-AI) ───
    // Credits = ceil(total_tokens / 1500), min 1, max 10
    // This ensures fair billing based on actual AI consumption
    if (waLimit > 0) {
      const tokensUsed = aiResult.tokens_used || 0
      const creditsUsed = Math.min(10, Math.max(1, Math.ceil(tokensUsed / 1500)))
      let creditsFailed = false
      for (let w = 0; w < creditsUsed; w++) {
        const { data } = await supabase.rpc('increment_usage', { p_org_id: phoneUser.orgId, p_counter: 'whatsapp_count', p_limit: waLimit })
        if (data === false) { creditsFailed = true; break }
      }
      console.log(`📊 Post-AI usage: ${tokensUsed} tokens → ${creditsUsed} credit(s) consumed (type=${msgInfo.type})${creditsFailed ? ' ⚠️ hit limit mid-increment' : ''}`)

      // ─── 80% USAGE WARNING (WhatsApp + Email) ───
      try {
        const period = currentMonthBRT()
        const { data: updatedUsage } = await supabase
          .from('usage_counters')
          .select('whatsapp_count')
          .eq('organization_id', phoneUser.orgId)
          .eq('period', period)
          .maybeSingle()
        const updatedCount = updatedUsage?.whatsapp_count || 0
        const threshold80 = Math.floor(waLimit * 0.8)
        if (updatedCount >= threshold80 && updatedCount < waLimit) {
          const idempKey = `warn80-whatsapp-${phoneUser.orgId}-${period}`
          // Check dedup via email_send_log
          const { data: alreadySent } = await supabase
            .from('email_send_log')
            .select('id')
            .eq('template_name', 'usage-warning')
            .like('metadata', `%${idempKey}%`)
            .limit(1)
          if (!alreadySent || alreadySent.length === 0) {
            const pct = Math.round((updatedCount / waLimit) * 100)
            const warnName = phoneUser.userName || msgInfo.senderName || ''
            const warnMsg = v2RenderUsagePreWarning({ name: warnName, pct, limit: waLimit })
            await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: warnMsg, kind: 'final_receipt', messageId: messageId })

            // Send usage-warning email
            const { data: memberEmails } = await supabase.rpc('get_org_member_emails', { p_org_id: phoneUser.orgId })
            if (memberEmails && memberEmails.length > 0) {
              await sendAppEmail({
                  templateName: 'usage-warning',
                  recipientEmail: memberEmails[0].email,
                  idempotencyKey: idempKey,
                  templateData: { name: warnName, resource: 'whatsapp_count', limit: waLimit, current: updatedCount },
                })
            }
            // Push alerta 80% de créditos IA (best-effort, nunca bloqueia)
            if (phoneUser.orgId) {
              await maybeAlertAiCreditThreshold(supabase, {
                orgId: phoneUser.orgId,
                userId: phoneUser.userId ?? undefined,
                counter: 'whatsapp_count',
                limit: waLimit,
              })
            }
            console.log(`⚠️ 80% usage warning sent: ${updatedCount}/${waLimit} (${pct}%)`)
          }
        }
      } catch (warnErr) {
        console.error('📧 Failed to send 80% usage warning:', warnErr)
      }
    }

    // Fallback: guarantee reply_message is never empty
    if (!aiResult.reply_message) {
      if (aiResult.action === 'register' && aiResult.amount > 0) {
        aiResult.reply_message = buildReceipt({
          type: aiResult.type === 'income' ? 'income' : 'expense',
          amount: aiResult.amount,
          category: aiResult.category ? displayCategory(aiResult.category) : null,
          subcategory: aiResult.subcategory || null,
          description: aiResult.description || null,
          cardName: aiResult.credit_card_name || null,
          billingMonth: aiResult.billing_month || null,
          purchaseDate: aiResult.purchase_date || aiResult.date || null,
          dueDate: aiResult.due_date || aiResult.payment_date || null,
          isPaid: !!aiResult.is_already_paid,
        })
        console.log('⚠️ reply_message was empty for register — standardized receipt generated')
      } else if (aiResult.action === 'register_multiple') {
        aiResult.reply_message = `✅ *Lançamentos registrados.*` + conversationalActionsHint('batch')
        console.log('⚠️ reply_message was empty for register_multiple — fallback generated')
      }
    }

    // Fallback: if Gemini omitted action but has valid amount + confidence, force register
    if (!aiResult.action && aiResult.amount > 0 && (aiResult.confidence_score ?? 0) >= 0.5) {
      console.log(`🔄 Fallback: action was undefined but amount=${aiResult.amount}, confidence=${aiResult.confidence_score}. Forcing register.`)
      aiResult.action = 'register'
    }

    if (aiResult.media_transcription) {
      console.log(`📝 Media transcription: ${aiResult.media_transcription.substring(0, 100)}`)
    }

    if (msgInfo.type === 'image') {
      const imageSignalText = [msgInfo.text || '', aiResult.media_transcription || '', aiResult.description || ''].join(' ')
      const financialImageSignal = looksLikeFinancialImageSignal(imageSignalText)
      const hasTranscription = hasUsefulImageTranscription(aiResult.media_transcription)
      const hasAmount = Number(aiResult.amount || 0) > 0
      const hasDescription = !!(aiResult.description && String(aiResult.description).trim().length >= 3)

      // BATCH-AWARE: register_multiple guarda os dados em `transactions[]`,
      // não em `amount`/`description` do topo. Sem essa verificação, um lote
      // válido (ex.: 2 push notifications do Nubank em 1 imagem) era
      // rebaixado para "pendente" pelo branch `financial_partial`.
      const isValidBatchResult =
        aiResult.action === 'register_multiple' &&
        Array.isArray(aiResult.transactions) &&
        aiResult.transactions.length >= 2 &&
        aiResult.transactions.every((t: any) =>
          Number(t?.amount || 0) > 0 &&
          ((t?.description && String(t.description).trim().length >= 2) ||
           (t?.category && String(t.category).trim().length >= 2))
        )

      // Sinais financeiros já extraídos por uma camada upstream (V3 lean
      // transcribe, V2 multimodal, etc) e propagados via aiResult: mesmo que
      // o classifier final tenha devolvido conversation/ask_clarification, NÃO
      // podemos mentir pro usuário que a imagem está "escura ou borrada"
      // quando temos texto de OCR rico. Aceitamos qualquer um destes como
      // sinal suficiente pra pular o fallback cego image_no_text.
      const hasBatchSignal =
        Array.isArray(aiResult.transactions) &&
        aiResult.transactions.length >= 1 &&
        aiResult.transactions.some((t: any) => Number(t?.amount || 0) > 0)
      const hasAnyFinancialSignal =
        hasTranscription || hasAmount || hasDescription || hasBatchSignal || financialImageSignal

      if (isValidBatchResult) {
        console.log(`🖼️ Image guard: register_multiple válido com ${aiResult.transactions.length} itens — pulando guard single`)
        console.info('[image_pipeline_outcome]', JSON.stringify({
          phone: msgInfo.phone, outcome: 'legacy_batch_ok', items: aiResult.transactions.length,
        }))
      } else if (!hasAnyFinancialSignal) {
        console.log('🖼️ Image guard: no usable OCR/content extracted — considerando segunda chance', JSON.stringify({
          has_transcription: hasTranscription, has_amount: hasAmount,
          has_description: hasDescription, has_batch_signal: hasBatchSignal,
          financial_signal_text: financialImageSignal,
        }))

        // Higienização 04/08/2026: a "segunda chance" de OCR via transcritor
        // lean foi removida junto com o caminho de transcrição prévia. Mídia
        // tem UMA leitura de IA, feita pelo turnResolver. Aqui só resta a
        // mensagem honesta.
        console.info('[image_pipeline_outcome]', JSON.stringify({
          phone: msgInfo.phone, outcome: 'image_no_text_fallback',
        }))
        aiResult.action = 'conversation'
        aiResult.reply_message = renderValidationError('image_no_text', {
          hint: 'Se for um print bancário, tente reenviar sem corte e com o valor visível.',
        })

      } else if (financialImageSignal && !hasBatchSignal && (!hasAmount || !hasDescription)) {
        console.log('🖼️ Image guard: financial image partially understood — using pending-style image fallback')
        console.info('[image_pipeline_outcome]', JSON.stringify({
          phone: msgInfo.phone, outcome: 'legacy_financial_partial',
        }))
        aiResult.action = 'conversation'
        aiResult.reply_message = renderImageProcessingFallback({
          kind: 'financial_partial',
          description: aiResult.description || null,
          amount: hasAmount ? Number(aiResult.amount) : null,
          cardName: aiResult.credit_card_name || null,
        })
      } else {
        // Caminho legacy resolveu com sinal financeiro utilizável.
        console.info('[image_pipeline_outcome]', JSON.stringify({
          phone: msgInfo.phone, outcome: 'legacy_ok',
          has_amount: hasAmount, has_description: hasDescription,
        }))
      }
    }

    // 7a. Override: if AI hesitated but actually found a value with decent confidence, force register
    // BUT only if the current message actually contains a numeric value (not a short confirmation)
    const currentMsgText = msgInfo.text || ''
    const msgHasNumber = /\d+[.,]?\d*/.test(currentMsgText)
    const isShortMsg = currentMsgText.trim().length < 30
    
    const shouldForceRegister = aiResult.action === 'ask_clarification'
      && aiResult.amount > 0
      && (aiResult.confidence_score ?? 0) >= 0.5
      && (!isShortMsg || msgHasNumber) // Only force if message has a number OR is not short
      if (shouldForceRegister) {
      console.log(`🔄 Override: AI said ask_clarification but has amount=${aiResult.amount} with confidence=${aiResult.confidence_score}. Forcing register.`)
      aiResult.action = 'register'
      if (!aiResult.reply_message?.includes('✅')) {
          aiResult.reply_message = buildReceipt({
            type: aiResult.type === 'income' ? 'income' : 'expense',
            amount: aiResult.amount,
            category: aiResult.category ? displayCategory(aiResult.category) : null,
            subcategory: aiResult.subcategory || null,
            description: aiResult.description || null,
            cardName: aiResult.credit_card_name || null,
            billingMonth: aiResult.billing_month || null,
            purchaseDate: aiResult.purchase_date || aiResult.date || null,
            dueDate: aiResult.due_date || aiResult.payment_date || null,
            isPaid: !!aiResult.is_already_paid,
          })
      }
    }
    
    // ─── GUARD RAIL PÓS-IA: bloquear registro sem valor novo na mensagem ───
    // Exception: if message contains edit-intent keywords, don't block — it's an edit request
    const editIntentPattern = /categor|subcategor|muda|mudar|coloque|coloca|troca|trocar|altera|alterar|la ca|editar|edita/i
    const hasEditIntent = editIntentPattern.test(currentMsgText)
    
    if ((aiResult.action === 'register' || aiResult.action === 'register_multiple') && isShortMsg && !msgHasNumber && msgInfo.type === 'text') {
      if (hasEditIntent) {
        console.log(`🛡️ POST-AI GUARD: Edit intent detected in "${currentMsgText}". Allowing as conversation instead of blocking.`)
        aiResult.action = 'conversation'
        if (aiResult.reply_message && (aiResult.reply_message.includes('✅') || aiResult.reply_message.toLowerCase().includes('lancei') || aiResult.reply_message.toLowerCase().includes('registrei'))) {
          aiResult.reply_message = 'Para ajustar o último lançamento, indique o que deseja alterar: categoria, valor ou descrição. Ex.: *muda para Alimentação*.'
        }
      } else {
        console.log(`POST-AI GUARD: Blocking register from short message "${currentMsgText}" with no numeric value. AI wanted amount=${aiResult.amount}. Forcing conversation.`)
        aiResult.action = 'conversation'
        if (aiResult.reply_message && (aiResult.reply_message.includes('✅') || aiResult.reply_message.toLowerCase().includes('lancei') || aiResult.reply_message.toLowerCase().includes('registrei'))) {
          aiResult.reply_message = 'Para ajustar o último lançamento, indique o que deseja alterar: categoria, valor ou descrição. Para um novo registro, envie também o valor.'
        }
      }
    }

    let transactionId: string | null = null
    let contasPagarId: string | null = null
    let contasReceberId: string | null = null
    let replySent = false
    let contextualMenuToPersist: { source: string; options: LastMenuOption[] } | null = null
    let contextualBudgetMetaToPersist: { category: string; categoryDisplay: string; pct: number } | null = null

    // ─── DATE VALIDATION: block old dates, confirm previous month ───────
    const validateTransactionDate = (dateStr: string | undefined | null): { valid: boolean; date: string; blocked: boolean; needsConfirmation: boolean } => {
      const now = new Date()
      const currentYear = now.getFullYear()
      const currentMonth = now.getMonth() // 0-indexed
      const today = now.toISOString().split('T')[0]
      
      if (!dateStr) return { valid: true, date: today, blocked: false, needsConfirmation: false }
      
      const parsed = new Date(dateStr + 'T12:00:00') // avoid timezone issues
      if (isNaN(parsed.getTime())) return { valid: true, date: today, blocked: false, needsConfirmation: false }
      
      const txYear = parsed.getFullYear()
      const txMonth = parsed.getMonth()
      
      // Calculate month difference
      const monthDiff = (currentYear - txYear) * 12 + (currentMonth - txMonth)
      
      if (monthDiff < 0) {
        // Future date — allow (could be a bill due date)
        return { valid: true, date: dateStr, blocked: false, needsConfirmation: false }
      } else if (monthDiff === 0) {
        // Current month — OK
        return { valid: true, date: dateStr, blocked: false, needsConfirmation: false }
      } else if (monthDiff === 1) {
        // Previous month — needs user confirmation
        return { valid: false, date: dateStr, blocked: false, needsConfirmation: true }
      } else {
        // 2+ months old — blocked
        return { valid: false, date: dateStr, blocked: true, needsConfirmation: false }
      }
    }

    // Check if user recently confirmed a previous-month registration
    const userRecentlyConfirmedPreviousMonth = (history: Array<{ role: string; content: string }>): boolean => {
      // Look at last 4 messages for a confirmation pattern after a date question
      const recent = history.slice(-4)
      let askedAboutDate = false
      for (const msg of recent) {
        if (msg.role === 'assistant' && msg.content.includes('mês passado') && (msg.content.includes('Confirma') || msg.content.includes('confirma'))) {
          askedAboutDate = true
        }
        if (askedAboutDate && msg.role === 'user') {
          const lower = msg.content.toLowerCase().trim()
          if (['sim', 'yes', 'confirmo', 'pode registrar', 'confirma', 'isso', 's', 'ok', 'pode', 'isso mesmo'].includes(lower)) {
            return true
          }
        }
      }
      return false
    }

    // Validate date for single register — wrapped in try-catch for safety
    try {
    if (aiResult.action === 'register' && aiResult.amount && aiResult.amount > 0) {
      const dateCheck = validateTransactionDate(aiResult.date)
      if (dateCheck.blocked) {
        console.log(`🚫 DATE BLOCK: Transaction date ${aiResult.date} is older than previous month. Blocking.`)
        aiResult.action = 'conversation'
        aiResult.reply_message = '📅 Esse lançamento é de mais de um mês atrás — pelo WhatsApp, trabalho com o mês atual e o anterior para manter tudo organizado! Para datas mais antigas, registre no app — lá dá pra colocar qualquer data! 💡'
      } else if (dateCheck.needsConfirmation) {
        const confirmed = userRecentlyConfirmedPreviousMonth(history)
        if (!confirmed) {
          console.log(`⚠️ DATE CONFIRM: Transaction date ${aiResult.date} is from previous month. Asking confirmation.`)
          const txDate = new Date(aiResult.date + 'T12:00:00')
          const monthNames = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
          const monthLabel = `${monthNames[txDate.getMonth()]}/${txDate.getFullYear()}`
          // Save pending transaction data so confirmation "sim" can register directly
          aiResult._pendingTransaction = {
            amount: aiResult.amount,
            description: aiResult.description,
            category: aiResult.category,
            subcategory: aiResult.subcategory,
            date: aiResult.date,
            type: aiResult.type || 'expense',
            credit_card_name: aiResult.credit_card_name || null,
            parcela_atual: aiResult.parcela_atual || null,
            total_parcelas: aiResult.total_parcelas || null,
            valor_mode: aiResult.valor_mode || 'total',
            fornecedor: aiResult.fornecedor || null,
          }
          aiResult.action = 'date_confirmation'
          aiResult.reply_message = `📅 Esse lançamento é do mês passado (${monthLabel}). Confirma o registro de R$${aiResult.amount.toFixed(2).replace('.', ',')} em *${displayCategory(aiResult.category || 'outros')}*?`
        } else {
          console.log(`✅ DATE CONFIRMED: User already confirmed previous month. Proceeding.`)
          aiResult.date = dateCheck.date
        }
      } else {
        aiResult.date = dateCheck.date
      }
    }

    // Validate dates for register_multiple
    if (aiResult.action === 'register_multiple' && Array.isArray(aiResult.transactions)) {
      const confirmed = userRecentlyConfirmedPreviousMonth(history)
      let hasBlocked = false
      let hasNeedsConfirm = false
      
      for (const tx of aiResult.transactions) {
        const dateCheck = validateTransactionDate(tx.date)
        if (dateCheck.blocked) { hasBlocked = true; break }
        if (dateCheck.needsConfirmation && !confirmed) { hasNeedsConfirm = true; break }
      }
      
      if (hasBlocked) {
        console.log(`🚫 DATE BLOCK (batch): Some transactions have dates older than previous month. Blocking entire batch.`)
        aiResult.action = 'conversation'
        aiResult.reply_message = `📅 Algumas dessas transações são de mais de um mês atrás. Pelo WhatsApp, eu trabalho só com mês atual e anterior.\n\nPra datas mais antigas, registra no app — você consegue colocar qualquer data lá:\nhttps://${AXIA_URLS.transactions}`
    } else if (hasNeedsConfirm) {
        console.log(`⚠️ DATE CONFIRM (batch): Some transactions are from previous month. Asking confirmation.`)
        aiResult.action = 'date_confirmation'
        aiResult.reply_message = `📅 Algumas transações são do mês passado. Confirma o registro de todas?\n*[S]* Sim  *[N]* Deixa pra lá`
        // Store pending transactions via _pendingTransaction so saveConversation serializes as pending_transaction
        aiResult._pendingTransaction = {
          is_batch: true,
          transactions: aiResult.transactions,
          type: aiResult.type || 'despesa',
        }
      }
    }
    } catch (dateValidationErr) {
      console.error(`⚠️ Date validation error (safe fallback): ${dateValidationErr instanceof Error ? dateValidationErr.message : dateValidationErr}`)
      // Don't crash — proceed with AI result as-is
    }

    // POST-AI FIX: If AI said "conversation" about "mês passado" but date is actually current month, override to register
    try {
      if (aiResult.action === 'conversation' && aiResult.amount && aiResult.amount > 0 && aiResult.date) {
        const dateCheck = validateTransactionDate(aiResult.date)
        if (!dateCheck.blocked && !dateCheck.needsConfirmation && 
            aiResult.reply_message && aiResult.reply_message.includes('mês passado')) {
          console.log(`🔄 POST-AI FIX: AI incorrectly said "mês passado" for date ${aiResult.date} which is current month. Forcing register.`)
          aiResult.action = 'register'
          aiResult.reply_message = buildReceipt({
            type: aiResult.type === 'income' ? 'income' : 'expense',
            amount: aiResult.amount,
            category: aiResult.category ? displayCategory(aiResult.category) : null,
            subcategory: aiResult.subcategory || null,
            description: aiResult.description || null,
            cardName: aiResult.credit_card_name || null,
            billingMonth: aiResult.billing_month || null,
            dueDate: aiResult.due_date || aiResult.payment_date || null,
            isPaid: !!aiResult.is_already_paid,
          })
        }
      }
    } catch (postAiFixErr) {
      console.warn('⚠️ Post-AI fix error (safe fallback):', postAiFixErr instanceof Error ? postAiFixErr.message : postAiFixErr)
    }

    // 7b. Normalize category before any DB insert
    // Category maps already loaded via initCategoryMaps — just extract names for legacy calls
    orgCustomCatNames = customCategories.map((c: any) => c.nome)
    orgCustomSubs = customSubcategories.map((s: any) => ({ categoria: s.categoria, nome: s.nome }))

    // Normalize single register category + subcategory
    let categoryFellBackToOutros = false
    let originalRequestedCategory = ''
    if (aiResult.category) {
      originalRequestedCategory = aiResult.category
      aiResult.category = normalizeCategory(aiResult.category, orgCustomCatNames)
      aiResult.subcategory = normalizeSubcategory(aiResult.subcategory, aiResult.category, orgCustomSubs)
      // Detect when AI category was normalized to "outros" unexpectedly
      if (aiResult.category === 'outros' && originalRequestedCategory.toLowerCase().trim() !== 'outros') {
        categoryFellBackToOutros = true
      }
    }

    // Normalize register_multiple categories + subcategories
    if (aiResult.action === 'register_multiple' && Array.isArray(aiResult.transactions)) {
      for (const tx of aiResult.transactions) {
        if (tx.category) {
          tx.category = normalizeCategory(tx.category, orgCustomCatNames)
          tx.subcategory = normalizeSubcategory(tx.subcategory, tx.category, orgCustomSubs)
        }
      }
    }

    const semanticBatchInput = normalizeFinancialText(aiResult.media_transcription || msgInfo.text || '')
    const parsedBatch = parseBatchMultimodal({
      text: semanticBatchInput.text || aiResult.media_transcription || msgInfo.text || '',
      source: msgInfo.type === 'audio' ? 'audio' : msgInfo.type === 'image' ? 'image' : 'text',
    })
    const batchOverride = shouldPromoteBatchDraft({
      parsedBatch,
      aiAction: aiResult.action,
      aiTransactions: Array.isArray(aiResult.transactions) ? aiResult.transactions : null,
      aiDescription: aiResult.description || null,
      rawText: msgInfo.text || '',
      normalizedText: semanticBatchInput.text || '',
    })

    if (phoneUser.orgId && batchOverride) {
      if (aiResult.action !== 'register_multiple') {
        console.log('🔁 Promoting single-register AI result to batch_draft_review via deterministic parser')
      }
      const reviewDecision = assessBatchReviewNeed({
        parsedBatch,
        aiAction: aiResult.action,
        aiTransactions: Array.isArray(aiResult.transactions) ? aiResult.transactions : null,
        aiDescription: aiResult.description || null,
        rawText: msgInfo.text || '',
        normalizedText: semanticBatchInput.text || '',
      })
      let draft = buildBatchDraft({
        source: parsedBatch.source,
        status: 'awaiting_confirmation',
        review_reason: reviewDecision.reason,
        review_risk_flags: reviewDecision.riskFlags,
        items: (parsedBatch.ok ? parsedBatch.items : (Array.isArray(aiResult.transactions) ? aiResult.transactions : []).map((tx: any) => ({
          item_id: crypto.randomUUID(),
          type: tx.type === 'income' ? 'income' : 'expense',
          amount_total: Number(tx.amount || 0),
          amount_per_installment: (tx.total_parcelas || tx.installments || 1) > 1
            ? Number((Number(tx.amount || 0) / Number(tx.total_parcelas || tx.installments || 1)).toFixed(2))
            : Number(tx.amount || 0),
          installments: Math.max(1, Number(tx.total_parcelas || tx.installments || 1)),
          installment_current: Math.max(1, Number(tx.parcela_atual || 1)),
          description: tx.description || 'Lançamento',
          category: tx.category ?? null,
          subcategory: tx.subcategory ?? null,
          card_name: tx.credit_card_name || aiResult.credit_card_name || null,
          due_date: tx.date || null,
          billing_month: tx.billing_month || null,
          confidence: aiResult.confidence_score || 0.9,
          source_excerpt: tx.description || null,
          assumptions: semanticBatchInput.corrections.length
            ? semanticBatchInput.corrections.slice(0, 3).map((item) => `${item.from} → ${item.to}`)
            : undefined,
        }))),
      })
      draft = await enrichBatchDraftForPreview({ supabase, organizationId: phoneUser.orgId, draft })

      if (phoneUser.userId) {
        interimTimer.cancel()
        typing.stop()
        return await finalizeBatchReviewHandoff({
          supabase,
          instance: msgInfo.instance || '',
          phone: msgInfo.phone,
          organizationId: phoneUser.orgId,
          userId: phoneUser.userId,
          inboundText: msgInfo.text || `[${msgInfo.type}]`,
          messageType: msgInfo.type === 'audio' || msgInfo.type === 'image' ? msgInfo.type : 'text',
          draft,
          messageId: messageId || undefined,
        })
      }
    }

    // 7b. Act on the AI decision
    if (aiResult.action === 'register' && aiResult.amount && aiResult.amount > 0) {
      const resolvedUserId = phoneUser.userId || keyData.user_id
      let transactionType = aiResult.type || 'expense'

      // ─── HARD-CODE GUARD: income categories must be income type ─────
      const INCOME_CATEGORY_SLUGS = ['salario', 'freelance', 'vendas', 'investimentos', 'receita', 'recebimento', 'outros_receita']
      if (transactionType === 'expense' && INCOME_CATEGORY_SLUGS.includes(aiResult.category)) {
        console.log(`🔄 AUTO-FIX: AI returned expense but category "${aiResult.category}" is income. Forcing income.`)
        transactionType = 'income'
        aiResult.type = 'income'
      }

      // ─── HARD-CODE GUARD: fatura/cartão context must be expense ─────
      const originalText = (msgInfo.text || '').toLowerCase()
      if (transactionType === 'income' && (/fatura|cartão|cartao|cart[aã]o/.test(originalText) || aiResult.credit_card_name)) {
        console.log(`🔄 AUTO-FIX: AI returned income but user mentioned fatura/cartão. Forcing expense.`)
        transactionType = 'expense'
        aiResult.type = 'expense'
        // Also fix category if it was set to 'receita'
        if (aiResult.category === 'receita' || aiResult.category === 'salario' || aiResult.category === 'freelance') {
          aiResult.category = 'outros'
        }
        // Fix reply message so user doesn't see "Recebimento"
        const valorFmt = aiResult.amount.toFixed(2).replace('.', ',')
        aiResult.reply_message = buildReceipt({
          type: 'expense',
          amount: Number(aiResult.amount || valorFmt.replace(',', '.')),
          category: aiResult.category && aiResult.category !== 'outros' ? displayCategory(aiResult.category) : aiResult.category,
          subcategory: aiResult.subcategory || null,
          description: aiResult.description || null,
          cardName: aiResult.credit_card_name || null,
          billingMonth: aiResult.billing_month || null,
          dueDate: aiResult.due_date || aiResult.payment_date || null,
          isPaid: !!aiResult.is_already_paid,
        })
      }

      // ─── DEDUP GUARD: Check for recent duplicate before inserting ─────
      const isMediaMessage = msgInfo.type === 'image' || msgInfo.type === 'audio'
      const duplicate = await checkRecentDuplicate(supabase, phoneUser.orgId!, transactionType, aiResult.amount, aiResult.category, aiResult.description, isMediaMessage)
      if (duplicate) {
        const agoMs = Date.now() - new Date(duplicate.created_at).getTime()
        const agoMin = Math.round(agoMs / 60000)
        const valorFormatado = duplicate.valor.toFixed(2).replace('.', ',')
        console.log(`🚫 DEDUP: Blocking duplicate registration. Existing: ${duplicate.id} (${duplicate.descricao}, R$${valorFormatado}, ${agoMin}min ago)`)

        // Don't insert — inform the user with full context
        const tipoLabel = transactionType === 'income' ? 'receita' : 'despesa'
        const descLabel = duplicate.descricao || tipoLabel
        const dupCatDisplay = duplicate.categoria ? ` | 📂 *${displayCategory(duplicate.categoria)}*${duplicate.subcategoria ? ` (*${duplicate.subcategoria}*)` : ''}` : ''
        const agoLabel = agoMin < 60 ? `há ${agoMin} min` : `há ${Math.round(agoMin / 60)}h`
        aiResult.reply_message = `⚠️ Já registrei um lançamento parecido ${agoLabel}:\n\n💰 R$${valorFormatado} | 📝 ${descLabel}${dupCatDisplay}\n\n_Posso registrar mesmo assim (vão ficar 2), ignorar este, ou te mostrar o original — me diz o que prefere._`
        // Save pending transaction data so we can register on "sim" confirmation
        aiResult.action = 'duplicate_warning'
        aiResult._pendingTransaction = {
          amount: aiResult.amount,
          category: aiResult.category,
          subcategory: aiResult.subcategory,
          description: aiResult.description,
          type: transactionType,
          credit_card_name: aiResult.credit_card_name,
          date: aiResult.date,
          parcela_atual: aiResult.parcela_atual,
          total_parcelas: aiResult.total_parcelas,
          valor_mode: aiResult.valor_mode,
          fornecedor: aiResult.fornecedor || aiResult.description,
        }
      }

      // Append friendly feedback if category fell back to "outros"
      if (categoryFellBackToOutros && aiResult.action === 'register' && aiResult.reply_message) {
        aiResult.reply_message += `\n\n💡 Salvei em *Outros* por enquanto porque a categoria "*${originalRequestedCategory}*" ainda não foi criada no seu perfil.\n\n✏️ Quer mudar? Me diz: "muda pra Alimentação" (ou outra categoria que já tenha).\n\n🚀 E se quiser ter essa categoria sempre disponível, é só criar em *Configurações* no app — leva menos de 1 minuto e seus próximos lançamentos já ficam organizados automaticamente!`
      }

      // Only insert if not blocked by dedup
      if (aiResult.action === 'register') {
        if (transactionType === 'income') {
          // Check for existing recurring entry before creating new one
          const recurringMatch = await findMatchingRecurring(
            supabase, phoneUser.orgId!, 'income',
            aiResult.category || null, aiResult.amount, aiResult.description || null
          )

          if (recurringMatch) {
            const today = todayBRT()
            const { error: updateErr } = await supabase.from('contas_receber')
              .update({ status: 'recebido', data_recebimento: today, updated_at: new Date().toISOString() })
              .eq('id', recurringMatch.id)

            if (updateErr) throw new Error(`DB error updating contas_receber: ${updateErr.message}`)
            transactionId = recurringMatch.id
            contasReceberId = recurringMatch.id
            console.log(`✅ Recurring income marked as received: ${transactionId}`)

            const valorFormatado = recurringMatch.valor.toFixed(2).replace('.', ',')
            const recCatLabel = displayCategory(recurringMatch.categoria || aiResult.category || 'outros')
            const recSubLabel = recurringMatch.subcategoria ? ` (*${recurringMatch.subcategoria}*)` : ''
            aiResult.reply_message = buildReceipt({
              type: 'income',
              amount: Number(recurringMatch.valor),
              category: displayCategory(recurringMatch.categoria || aiResult.category || 'outros'),
              subcategory: recurringMatch.subcategoria || null,
              description: recurringMatch.descricao,
              isPaid: true,
              dueDate: today,
              extraNote: 'Já era recorrente — marquei como recebido.',
            })
          } else {
            // --- Apply classification_rules override BEFORE inserting income ---
            const descForIncomeRules = (aiResult.description || '').toLowerCase()
            const matchedIncomeRule = classificationRules.find((r: any) =>
              isValidLearnableKeyword(r.keyword) &&
              descForIncomeRules.includes(r.keyword.toLowerCase()) &&
              (r.tipo || 'pagar') === 'receber'
            )
            if (matchedIncomeRule) {
              const normalizedRuleCat = normalizeCategory(matchedIncomeRule.categoria, orgCustomCatNames)
              console.log(`📏 Income classification rule matched: "${matchedIncomeRule.keyword}" → ${normalizedRuleCat}/${matchedIncomeRule.subcategoria || '-'}`)
              aiResult.category = normalizedRuleCat
              if (matchedIncomeRule.subcategoria) aiResult.subcategory = matchedIncomeRule.subcategoria
              if (matchedIncomeRule.fornecedor) aiResult.description = matchedIncomeRule.fornecedor
            }

            // Installment detection for single income transactions
            const incomeParcelaAtual = aiResult.parcela_atual || null
            const incomeTotalParcelas = aiResult.total_parcelas || null
            const incomeHasInstallments = incomeParcelaAtual && incomeTotalParcelas && incomeTotalParcelas > 1
            const incomeRecurrenceGroupId = incomeHasInstallments ? crypto.randomUUID() : null

            const isIncomePaid = aiResult.is_already_paid === true
            const { data: incomeTxAudit, error: incomeTxAuditErr } = await supabase.from('transactions').insert({
              amount: aiResult.amount,
              category: aiResult.category || 'receita',
              subcategory: aiResult.subcategory || null,
              description: aiResult.description || 'Receita via WhatsApp',
              ai_summary: `Receita registrada via WhatsApp`,
              sender_name: msgInfo.senderName || null,
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId || null,
              status: 'approved',
              confidence_score: 1.0,
              source: 'whatsapp',
              raw_message: msgInfo.text || aiResult.media_transcription || null,
              submitted_by_phone: msgInfo.phone || null,
              approved_at: new Date().toISOString(),
              approved_by: resolvedUserId,
            }).select('id').maybeSingle()
            if (incomeTxAuditErr) throw new Error(`DB error (transactions): ${incomeTxAuditErr.message}`)
            if (!incomeTxAudit?.id) throw new Error('DB error: transactions insert returned no rows (RLS may have blocked)')

            const { data: crData, error: crError } = await supabase.from('contas_receber').insert({
              valor: aiResult.amount,
              categoria: aiResult.category || 'receita',
              subcategoria: aiResult.subcategory || null,
              descricao: aiResult.description || 'Receita via WhatsApp',
              data_vencimento: aiResult.date || new Date().toISOString().split('T')[0],
              ...(isIncomePaid ? { data_recebimento: aiResult.date || new Date().toISOString().split('T')[0], status: 'recebido' } : { status: 'pendente' }),
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId || null,
              cliente: matchedIncomeRule?.fornecedor || aiResult.description || null,
              observacoes: `Registrado via WhatsApp. ${aiResult.media_transcription || ''}`.trim(),
              ...(incomeHasInstallments ? {
                parcela_atual: incomeParcelaAtual,
                total_parcelas: incomeTotalParcelas,
                recurrence_group_id: incomeRecurrenceGroupId,
                recorrente: true,
                recurrence_frequency: 'mensal',
              } : {}),
              origin_transaction_id: incomeTxAudit.id,
            }).select('id').maybeSingle()

            if (crError) throw new Error(`DB error (contas_receber): ${crError.message}`)
            if (!crData) throw new Error('DB error: contas_receber insert returned no rows (RLS may have blocked)')
            transactionId = incomeTxAudit.id
            contasReceberId = crData.id
            console.log(`✅ Income registered in contas_receber: ${crData.id}`)

            // Generate future installments for single income transactions
            if (incomeHasInstallments && incomeParcelaAtual < incomeTotalParcelas) {
              const remainingCount = incomeTotalParcelas - incomeParcelaAtual
              let nextDate = aiResult.date || new Date().toISOString().split('T')[0]
              console.log(`📅 Generating ${remainingCount} future income installments for "${aiResult.description}" (${incomeParcelaAtual}/${incomeTotalParcelas})`)

              for (let p = 1; p <= remainingCount; p++) {
                const d = new Date(nextDate + 'T00:00:00Z')
                d.setUTCMonth(d.getUTCMonth() + 1)
                nextDate = d.toISOString().split('T')[0]

                const { error: futureErr } = await supabase.from('contas_receber').insert({
                  descricao: aiResult.description || 'Receita via WhatsApp',
                  valor: aiResult.amount,
                  categoria: aiResult.category || 'receita',
                  subcategoria: aiResult.subcategory || null,
                  data_vencimento: nextDate,
                  status: 'pendente',
                  user_id: resolvedUserId,
                  organization_id: phoneUser.orgId || null,
                  cliente: matchedIncomeRule?.fornecedor || aiResult.description || null,
                  observacoes: `Parcela ${incomeParcelaAtual + p}/${incomeTotalParcelas} — gerada automaticamente via WhatsApp.`,
                  parcela_atual: incomeParcelaAtual + p,
                  total_parcelas: incomeTotalParcelas,
                  recurrence_group_id: incomeRecurrenceGroupId,
                  recorrente: true,
                  recurrence_frequency: 'mensal',
                  auto_generated: true,
                  origin_transaction_id: transactionId, // mesma FK em todas as parcelas da série (delete em cascata)
                })
                if (futureErr) {
                  console.warn(`⚠️ Future income installment ${incomeParcelaAtual + p}/${incomeTotalParcelas} insert failed: ${futureErr.message}`)
                }
              }
              console.log(`✅ Generated ${remainingCount} future income installments for "${aiResult.description}"`)
            }

            // Auto-learn classification rule from WhatsApp income
            if (aiResult.category && phoneUser.orgId && resolvedUserId) {
              const keyword = (aiResult.description || '').trim().toLowerCase().split(/\s+/).filter((w: string) => w.length >= 3).slice(0, 3).join(' ')
              if (keyword.length >= 3) {
              // Check if manual rule exists — don't overwrite
                const { data: existingIncomeRule } = await supabase.from('classification_rules')
                  .select('id, source')
                  .eq('organization_id', phoneUser.orgId)
                  .eq('keyword', keyword)
                  .eq('tipo', 'receber')
                  .maybeSingle()
                if (existingIncomeRule && (existingIncomeRule as any).source === 'manual') {
                  console.log(`⏭️ Skipping auto-learn for income "${keyword}" — manual rule exists`)
                } else {
                  await supabase.from('classification_rules').upsert({
                    keyword,
                    categoria: aiResult.category,
                    subcategoria: aiResult.subcategory || null,
                    fornecedor: aiResult.description || null,
                    organization_id: phoneUser.orgId,
                    user_id: resolvedUserId,
                    tipo: 'receber',
                    source: 'auto',
                  }, { onConflict: 'organization_id,keyword,tipo', ignoreDuplicates: false })
                  console.log(`📚 Auto-learned rule from income: "${keyword}" → ${aiResult.category}`)
                }
              }
            }
          }
        } else {
          // Skip recurring matching if user mentioned a credit card — always create new entry
          const skipRecurring = !!aiResult.credit_card_name
          const recurringMatch = skipRecurring ? null : await findMatchingRecurring(
            supabase, phoneUser.orgId!, 'expense',
            aiResult.category || null, aiResult.amount, aiResult.description || null
          )
          if (skipRecurring) {
            console.log(`ℹ️ Skipping recurring match because credit card was specified: ${aiResult.credit_card_name}`)
          }

          if (recurringMatch) {
            const today = todayBRT()
            const { error: updateErr } = await supabase.from('contas_pagar')
              .update({ status: 'pago', data_pagamento: today, updated_at: new Date().toISOString() })
              .eq('id', recurringMatch.id)

            if (updateErr) throw new Error(`DB error updating contas_pagar: ${updateErr.message}`)
            transactionId = recurringMatch.id
            contasPagarId = recurringMatch.id
            console.log(`✅ Recurring expense marked as paid: ${transactionId}`)

            const valorFormatado = recurringMatch.valor.toFixed(2).replace('.', ',')
            const recExpCatLabel = displayCategory(recurringMatch.categoria || aiResult.category || 'outros')
            const recExpSubLabel = recurringMatch.subcategoria ? ` (*${recurringMatch.subcategoria}*)` : ''
            aiResult.reply_message = buildReceipt({
              type: 'expense',
              amount: Number(recurringMatch.valor),
              category: displayCategory(recurringMatch.categoria || aiResult.category || 'outros'),
              subcategory: recurringMatch.subcategoria || null,
              description: recurringMatch.descricao,
              isPaid: true,
              dueDate: today,
              extraNote: 'Já era recorrente — marquei como pago.',
            })

            // Still create the transaction record for audit trail
            const { error: txError } = await supabase.from('transactions').insert({
              amount: recurringMatch.valor,
              category: recurringMatch.categoria || aiResult.category || 'outros',
              subcategory: aiResult.subcategory || null,
              description: aiResult.description || recurringMatch.descricao,
              ai_summary: `Recorrente atualizado: ${recurringMatch.descricao}`,
              sender_name: msgInfo.senderName || null,
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId || null,
              status: 'approved',
              confidence_score: 1.0,
              source: 'whatsapp',
              raw_message: msgInfo.text || aiResult.media_transcription || null,
              submitted_by_phone: msgInfo.phone || null,
              approved_at: new Date().toISOString(),
              approved_by: resolvedUserId,
            })
            if (txError) console.warn('⚠️ Audit transaction insert failed:', txError.message)
          } else {
            // No recurring match — original expense logic
            let txStatus = 'pending'
            const orgType = phoneUser.orgType || 'individual'
            const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)
            const score = aiResult.confidence_score ?? null
            if (isPersonalOrg) {
              txStatus = 'approved'
            } else if (score !== null && score >= 0.85) {
              txStatus = 'approved'
            } else if (score !== null && score < 0.85) {
              txStatus = 'pending'
            }

            // --- Apply classification_rules BEFORE inserting ---
            const descForRules = (aiResult.description || '').toLowerCase()
            const matchedRule = classificationRules.find(r =>
              isValidLearnableKeyword(r.keyword) &&
              descForRules.includes(r.keyword.toLowerCase()) &&
              (r.tipo || 'pagar') === 'pagar'
            )
            if (matchedRule) {
              const normalizedRuleCat = normalizeCategory(matchedRule.categoria, orgCustomCatNames)
              console.log(`📏 Classification rule matched: "${matchedRule.keyword}" → ${normalizedRuleCat}/${matchedRule.subcategoria || '-'}/${matchedRule.fornecedor || '-'}`)
              aiResult.category = normalizedRuleCat
              if (matchedRule.subcategoria) aiResult.subcategory = matchedRule.subcategoria
              if (matchedRule.fornecedor) aiResult.description = matchedRule.fornecedor
              // Update the reply message to reflect the correct category + transparency suffix
              const valorFmt = aiResult.amount.toFixed(2).replace('.', ',')
              aiResult.reply_message = `✅ Lancei R$${valorFmt} na categoria *${displayCategory(normalizedRuleCat)}*${matchedRule.subcategoria ? ` (${matchedRule.subcategoria})` : ''} _(regra automática)_. Se algo estiver errado, me avise!`
            }

            // --- Match credit card if mentioned (BEFORE inserts) ---
            let matchedCardId: string | null = null
            let matchedCardName: string | null = null
            let matchedCardClosingDay: number | null = null
            let matchedCardDueDay: number | null = null
            let mentionedCard = aiResult.credit_card_name || ''
            // FALLBACK: if AI didn't fill credit_card_name, try to extract from raw message text
            if (!mentionedCard && creditCards.length > 0) {
              const rawText = msgInfo.text || aiResult.media_transcription || ''
              if (rawText) {
                const textFallbackMatch = findCardByName(creditCards, rawText)
                if (textFallbackMatch) {
                  mentionedCard = textFallbackMatch.name
                  console.log(`💳 Fallback: extracted card "${mentionedCard}" from raw message text`)
                }
              }
            }
            if (mentionedCard && creditCards.length > 0) {
              const cardMatch = findCardByName(creditCards, mentionedCard)
              if (cardMatch) {
                matchedCardId = cardMatch.id
                matchedCardName = cardMatch.name
                matchedCardClosingDay = cardMatch.closing_day || null
                matchedCardDueDay = (cardMatch as any).due_day || null
                console.log(`💳 Matched credit card: ${cardMatch.name} (${cardMatch.id}), closing_day=${cardMatch.closing_day}, due_day=${matchedCardDueDay}`)
              } else if (creditCards.length === 1) {
                // AUTO-SELECT: only 1 card registered
                const autoCard = creditCards[0]
                matchedCardId = autoCard.id
                matchedCardName = autoCard.name
                matchedCardClosingDay = autoCard.closing_day || null
                matchedCardDueDay = (autoCard as any).due_day || null
                console.log(`💳 AUTO-SELECT: card "${mentionedCard}" not found, but only 1 card registered — using "${autoCard.name}"`)
              } else {
                console.log(`💳 Card "${mentionedCard}" not found — asking user to clarify`)
                const cardList = creditCards.map((c: any, i: number) => `${i + 1}. *${c.name}*`).join('\n')
                const valorFmt = aiResult.amount.toFixed(2).replace('.', ',')
                const catDisplay = displayCategory(aiResult.category || 'outros')
                const subSuffix = aiResult.subcategory ? ` (${aiResult.subcategory})` : ''
                aiResult.reply_message = `Identifiquei uma compra no cartão, mas o nome "*${mentionedCard}*" não corresponde a nenhum dos seus cartões cadastrados:\n\n${cardList}\n\nQual deles é o correto? Responda com o número ou nome.\n\n⏳ *Ainda não registrei* — aguardo sua resposta para lançar R$${valorFmt} em *${catDisplay}*${subSuffix}.`
                aiResult.action = 'chat'
                // Persist pending transaction data for deterministic follow-up
                aiResult._pendingTransaction = {
                  type: 'card_selection',
                  amount: aiResult.amount,
                  category: aiResult.category || 'outros',
                  subcategory: aiResult.subcategory || null,
                  description: aiResult.description || null,
                  date: aiResult.date || new Date().toISOString().split('T')[0],
                  credit_card_name: mentionedCard,
                  valor_mode: aiResult.valor_mode || 'total',
                  parcela_atual: aiResult.parcela_atual || null,
                  total_parcelas: aiResult.total_parcelas || null,
                  available_cards: creditCards.map((c: any) => ({ id: c.id, name: c.name })),
                }
              }
            }

            // --- Skip inserts if waiting for card clarification ---
            if (aiResult.action !== 'chat') {

            const { data: txData, error: txError } = await supabase.from('transactions').insert({
              amount: aiResult.amount,
              category: aiResult.category || 'outros',
              subcategory: aiResult.subcategory || null,
              description: aiResult.description || null,
              ai_summary: aiResult.reply_message?.substring(0, 120) || null,
              sender_name: msgInfo.senderName || null,
              image_url: msgInfo.type === 'image' ? msgInfo.mediaUrl : null,
              audio_url: msgInfo.type === 'audio' ? msgInfo.mediaUrl : null,
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId || null,
              status: txStatus,
              confidence_score: score,
              source: 'whatsapp',
              raw_message: msgInfo.text || aiResult.media_transcription || null,
              submitted_by_phone: msgInfo.phone || null,
              ...(txStatus === 'approved' ? { approved_at: new Date().toISOString(), approved_by: keyData.user_id } : {}),
            }).select('id').maybeSingle()

            if (txError) throw new Error(`DB error (transactions): ${txError.message}`)
            if (!txData) throw new Error('DB error: transactions insert returned no rows (RLS may have blocked)')
            transactionId = txData.id
            console.log(`✅ Expense registered: ${transactionId} (${txStatus})`)

            // --- Insert into contas_pagar ---
            const today = aiResult.date || new Date().toISOString().split('T')[0]
            // Credit card items MUST stay 'pendente' — the invoice will be paid in the system
            // Non-card items: set as 'pago' with data_pagamento so they appear in monthly_summary
            const isCardExpense = !!matchedCardId
            const isAlreadyPaid = !isCardExpense && aiResult.is_already_paid === true
            const cpStatus = isAlreadyPaid ? 'pago' : 'pendente'
            // Installment detection for single transactions
            const singleParcelaAtual = aiResult.parcela_atual || null
            const singleTotalParcelas = aiResult.total_parcelas || null
            const singleHasInstallments = singleParcelaAtual && singleTotalParcelas && singleTotalParcelas > 1
            const singleRecurrenceGroupId = singleHasInstallments ? crypto.randomUUID() : null

            // ─── valor_mode: divide total by installments ─────────────────────
            // GUARD: se há parcelas mas a IA NÃO declarou valor_mode explicitamente,
            // logamos um warning. O ideal é que a IA tenha pedido ask_clarification
            // (regra obrigatória no prompt). Se chegou aqui sem valor_mode, defaultamos
            // pra 'total' mas marcamos `valorModeAssumed` pra exibir aviso no recibo.
            const valorModeExplicit = aiResult.valor_mode === 'total' || aiResult.valor_mode === 'per_installment'
            const valorMode = valorModeExplicit ? aiResult.valor_mode : 'total'
            const valorModeAssumed = singleHasInstallments && !valorModeExplicit
            if (valorModeAssumed) {
              console.warn(`⚠️ valor_mode AUSENTE em parcelamento ${singleTotalParcelas}x — defaulting='total'. IA deveria ter pedido ask_clarification.`)
            }
            let installmentAmount = aiResult.amount
            let firstInstallmentAmount = aiResult.amount
            if (singleHasInstallments && valorMode === 'total' && singleTotalParcelas > 1) {
              // Divide total into equal installments, first absorbs rounding
              installmentAmount = Math.floor((aiResult.amount / singleTotalParcelas) * 100) / 100
              const remainder = Math.round((aiResult.amount - installmentAmount * singleTotalParcelas) * 100) / 100
              firstInstallmentAmount = Math.round((installmentAmount + remainder) * 100) / 100
              console.log(`💰 valor_mode=total${valorModeAssumed ? ' (ASSUMED)' : ''}: R$${aiResult.amount} ÷ ${singleTotalParcelas} = R$${installmentAmount}/parcela (1ª: R$${firstInstallmentAmount})`)
            }
            // For per_installment mode, amount stays as-is (each installment = amount)

            // Resolve data_vencimento real do cartão (billing_month + due_day)
            const cardResolvedSingle = matchedCardId
              ? resolveCardDueDate({ purchaseDate: today, closingDay: matchedCardClosingDay, dueDay: matchedCardDueDay })
              : { billing_month: null, data_vencimento: today }

            const { data: cpData, error: cpError } = await supabase.from('contas_pagar').insert({
              descricao: aiResult.description || 'Despesa via WhatsApp',
              valor: singleHasInstallments ? (singleParcelaAtual === 1 ? firstInstallmentAmount : installmentAmount) : aiResult.amount,
              categoria: aiResult.category || 'outros',
              subcategoria: aiResult.subcategory || null,
              data_vencimento: cardResolvedSingle.data_vencimento,
              data_compra: today,
              ...(isAlreadyPaid ? { data_pagamento: today } : {}),
              status: cpStatus,
              user_id: resolvedUserId,
              organization_id: phoneUser.orgId || null,
              fornecedor: matchedRule?.fornecedor || aiResult.description || null,
              apelido: matchedRule?.apelido || null,
              observacoes: `Registrado via WhatsApp. ${aiResult.media_transcription || msgInfo.text || ''}`.trim(),
              ...(matchedCardId ? { credit_card_id: matchedCardId, forma_pagamento: 'Cartão de Crédito', billing_month: cardResolvedSingle.billing_month } : {}),
              ...(singleHasInstallments ? {
                parcela_atual: singleParcelaAtual,
                total_parcelas: singleTotalParcelas,
                recurrence_group_id: singleRecurrenceGroupId,
                recorrente: true,
                recurrence_frequency: 'mensal',
              } : {}),
              classification_source: 'whatsapp',
              origin_transaction_id: transactionId, // FK pra delete em cascata via /transacoes
            }).select('id').maybeSingle()
            
            if (cpError) {
              console.error('⚠️ contas_pagar insert failed:', cpError.message)
              // Warn user subtly about the sync issue
              if (aiResult.reply_message) {
                aiResult.reply_message += '\n\n⚠️ Houve um ajuste técnico no registro financeiro — confira no app se está tudo certinho.'
              }
            } else if (cpData) {
              contasPagarId = cpData.id
              console.log(`✅ contas_pagar created: ${contasPagarId} (${cpStatus})${matchedCardName ? ` — cartão: ${matchedCardName}` : ''}`)

              // Rebuild reply_message to reflect actual card resolution.
              // Inclui o caminho COM parcelas pra garantir que o recibo mostre
              // 📦 Parcela X/Y + breakdown (Nx de R$Y · total R$Z).
              const bm = matchedCardName && matchedCardClosingDay ? calcBillingMonth(today, matchedCardClosingDay) : null
              const proximityWarn = matchedCardName && matchedCardClosingDay ? billingProximityWarning(today, matchedCardClosingDay, matchedCardName) : ''
              // Quando há parcelas: passa o TOTAL como amount (a função formatRegistrationConfirmation
              // detecta installment.total e exibe "Nx de R$Y · total R$Z" automaticamente).
              // Para per_installment, o total real é parcela × N.
              const receiptAmount = singleHasInstallments
                ? (valorMode === 'per_installment' ? aiResult.amount * singleTotalParcelas : aiResult.amount)
                : aiResult.amount
              const installmentBlock = singleHasInstallments
                ? { current: singleParcelaAtual!, total: singleTotalParcelas! }
                : null
              let receiptText = buildReceipt({
                type: 'expense',
                amount: receiptAmount,
                category: displayCategory(aiResult.category),
                subcategory: aiResult.subcategory || null,
                description: aiResult.description || null,
                cardName: matchedCardName || null,
                billingMonth: bm,
                purchaseDate: today,
                dueDate: today,
                isPaid: cpStatus === 'pago',
                installment: installmentBlock,
              })
              // Aviso quando o sistema teve que assumir valor_mode (IA não perguntou):
              if (valorModeAssumed) {
                const fmtBR = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                receiptText += `\n\n⚠️ _Assumi que *R$ ${fmtBR(aiResult.amount)}* era o valor *total* dividido em ${singleTotalParcelas}×. Se cada parcela é *R$ ${fmtBR(aiResult.amount)}*, responda *[1] Editar*._`
              }
              aiResult.reply_message = proximityWarn ? `${receiptText}\n${proximityWarn}` : receiptText

              // Generate future installments for single transactions
              if (singleHasInstallments && singleParcelaAtual < singleTotalParcelas) {
                const remainingCount = singleTotalParcelas - singleParcelaAtual
                let nextDate = today
                console.log(`📅 Generating ${remainingCount} future installments for "${aiResult.description}" (${singleParcelaAtual}/${singleTotalParcelas})`)

                for (let p = 1; p <= remainingCount; p++) {
                  const d = new Date(nextDate + 'T00:00:00Z')
                  d.setUTCMonth(d.getUTCMonth() + 1)
                  nextDate = d.toISOString().split('T')[0]

                  const cardResolvedFuture = matchedCardId
                    ? resolveCardDueDate({ purchaseDate: nextDate, closingDay: matchedCardClosingDay, dueDay: matchedCardDueDay })
                    : { billing_month: null, data_vencimento: nextDate }

                  const { error: futureErr } = await supabase.from('contas_pagar').insert({
                    descricao: aiResult.description || 'Despesa via WhatsApp',
                    valor: installmentAmount,
                    categoria: aiResult.category || 'outros',
                    subcategoria: aiResult.subcategory || null,
                    data_vencimento: cardResolvedFuture.data_vencimento,
                    data_compra: today,
                    status: 'pendente',
                    user_id: resolvedUserId,
                    organization_id: phoneUser.orgId || null,
                    fornecedor: matchedRule?.fornecedor || aiResult.description || null,
                    apelido: matchedRule?.apelido || null,
                    observacoes: `Parcela ${singleParcelaAtual + p}/${singleTotalParcelas} — gerada automaticamente via WhatsApp.`,
                    ...(matchedCardId ? { credit_card_id: matchedCardId, forma_pagamento: 'Cartão de Crédito', billing_month: cardResolvedFuture.billing_month } : {}),
                    parcela_atual: singleParcelaAtual + p,
                    total_parcelas: singleTotalParcelas,
                    recurrence_group_id: singleRecurrenceGroupId,
                    recorrente: true,
                    recurrence_frequency: 'mensal',
                    auto_generated: true,
                    origin_transaction_id: transactionId, // mesma FK em todas as parcelas da série
                  })
                  if (futureErr) {
                    console.warn(`⚠️ Future installment ${singleParcelaAtual + p}/${singleTotalParcelas} insert failed: ${futureErr.message}`)
                  }
                }
                console.log(`✅ Generated ${remainingCount} future installments for "${aiResult.description}"`)

                // Update reply to show per-installment value
                if (valorMode === 'total') {
                  const totalFmt = aiResult.amount.toFixed(2).replace('.', ',')
                  const parcelaFmt = installmentAmount.toFixed(2).replace('.', ',')
                  const catDisplay = displayCategory(aiResult.category)
                  const bm = matchedCardClosingDay ? calcBillingMonth(today, matchedCardClosingDay) : null
                  const firstBillingInfo = bm ? ` → 1ª parcela fatura de *${billingLabel(bm)}*` : ''
                  const cardSuffix = matchedCardName ? ` no cartão *${matchedCardName}*${firstBillingInfo}` : ''
                  aiResult.reply_message = `✅ Lancei R$${totalFmt} em *${catDisplay}* — ${singleTotalParcelas}x de R$${parcelaFmt}${cardSuffix}. Se algo estiver errado, me avise!`
                }
              }

              // Auto-learn classification rule from WhatsApp expense (only safe, non-generic keywords)
              if (aiResult.category && phoneUser.orgId && resolvedUserId && !SRV_GENERIC_TERMS.has((aiResult.category || '').toLowerCase()) && aiResult.category !== 'outros') {
                const rawSource = (matchedRule?.fornecedor || aiResult.description || '').trim()
                const keyword = extractKeywordSrv(rawSource, rawSource)
                if (keyword && isValidLearnableKeyword(keyword)) {
                  // Check if manual rule exists — don't overwrite
                  const { data: existingExpRule } = await supabase.from('classification_rules')
                    .select('id, source')
                    .eq('organization_id', phoneUser.orgId)
                    .eq('keyword', keyword)
                    .eq('tipo', 'pagar')
                    .maybeSingle()
                  if (existingExpRule && (existingExpRule as any).source === 'manual') {
                    console.log(`⏭️ Skipping auto-learn for expense "${keyword}" — manual rule exists`)
                  } else {
                    await supabase.from('classification_rules').upsert({
                      keyword,
                      categoria: aiResult.category,
                      subcategoria: aiResult.subcategory || null,
                      fornecedor: matchedRule?.fornecedor || aiResult.description || null,
                      organization_id: phoneUser.orgId,
                      user_id: resolvedUserId,
                      tipo: 'pagar',
                      source: 'auto',
                    }, { onConflict: 'organization_id,keyword,tipo', ignoreDuplicates: false })
                    console.log(`📚 Auto-learned rule from expense: "${keyword}" → ${aiResult.category}`)
                  }
                } else {
                  console.log(`⏭️ Auto-learn skipped — keyword "${rawSource}" is generic/short/numeric`)
                }
              }
            }
            } // end if (aiResult.action !== 'chat') — card clarification guard
          }
        }
      }
    }

    // 7c. Handle register_multiple — batch insert with plan gating
    //
    // PR-3c Fix D — Texto digitado SEMPRE permite multi-launch, independente de plano.
    // O gate `plan_limits.multi_transaction` aplica apenas a IMAGEM e ÁUDIO (ler
    // múltiplas notificações empilhadas em uma foto ou múltiplos lançamentos em
    // um áudio é capability premium). Texto colado pelo usuário NUNCA é gate de
    // plano — usuário que digita "15 milho / 24 salgadinho / 100 combustível"
    // está explicitamente pedindo N lançamentos. Negar isso é mentir sobre o
    // plano (a frase antiga "no seu plano atual eu registro um de cada vez"
    // era falsa porque o mesmo usuário acabou de ver 6 lançamentos da imagem).
    let insertedIds: string[] = []
    let insertedTxIds: string[] = []
    let batchDescriptions: string[] = []
    if (aiResult.action === 'register_multiple' && Array.isArray(aiResult.transactions) && aiResult.transactions.length > 0) {
      const resolvedUserId = phoneUser.userId || keyData.user_id

      // Check plan gating — só vale pra imagem/áudio.
      const sourceIsText = msgInfo.type === 'text'
      const { data: planGate } = await supabase.from('plan_limits').select('multi_transaction').eq('plan_key', phoneUser.planStatus || 'suspended').maybeSingle()
      const planMultiAllowed = planGate?.multi_transaction === true
      const multiAllowed = sourceIsText || planMultiAllowed

      let txToInsert = aiResult.transactions
      if (!multiAllowed) {
        console.log(`🔒 Plan "${phoneUser.planStatus}" does not allow multi_transaction for ${msgInfo.type}. Limiting to 1.`)
        txToInsert = [aiResult.transactions[0]]
        const totalSkipped = aiResult.transactions.length - 1
        // NOTE: reply_message will be set AFTER successful insert below
      } else if (sourceIsText && !planMultiAllowed) {
        console.log(`📝 [pr3c_text_multi_allowed] Plan "${phoneUser.planStatus}" gate bypassed for text source (${aiResult.transactions.length} items).`)
      }

      console.log(`📦 Batch inserting ${txToInsert.length} transactions (total extracted: ${aiResult.transactions.length})`)

      // Match credit card if mentioned
      let matchedCardId: string | null = null
      let matchedCardName: string | null = null
      let matchedCardClosingDay: number | null = null
      let matchedCardDueDay: number | null = null
      let mentionedCard = aiResult.credit_card_name || ''
      // FALLBACK: if AI didn't fill credit_card_name, try to extract from raw message text
      if (!mentionedCard && creditCards.length > 0) {
        const rawText = msgInfo.text || aiResult.media_transcription || ''
        if (rawText) {
          const textFallbackMatch = findCardByName(creditCards, rawText)
          if (textFallbackMatch) {
            mentionedCard = textFallbackMatch.name
            console.log(`💳 Batch fallback: extracted card "${mentionedCard}" from raw message text`)
          }
        }
      }
      if (mentionedCard && creditCards.length > 0) {
        const cardMatch = findCardByName(creditCards, mentionedCard)
        if (cardMatch) {
          matchedCardId = cardMatch.id
          matchedCardName = cardMatch.name
          matchedCardClosingDay = cardMatch.closing_day || null
          matchedCardDueDay = (cardMatch as any).due_day || null
          console.log(`💳 Batch: Matched credit card: ${cardMatch.name}, closing_day=${cardMatch.closing_day}, due_day=${matchedCardDueDay}`)
        } else if (creditCards.length === 1) {
          // AUTO-SELECT: only 1 card registered
          const autoCard = creditCards[0]
          matchedCardId = autoCard.id
          matchedCardName = autoCard.name
          matchedCardClosingDay = autoCard.closing_day || null
          matchedCardDueDay = (autoCard as any).due_day || null
          console.log(`💳 Batch AUTO-SELECT: card "${mentionedCard}" not found, but only 1 card registered — using "${autoCard.name}"`)
        } else {
          console.log(`💳 Batch: Card "${mentionedCard}" not found — asking user to clarify`)
          const cardList = creditCards.map((c: any, i: number) => `${i + 1}. *${c.name}*`).join('\n')
          const batchTotal = txToInsert.reduce((s: number, t: any) => s + (t.amount || 0), 0)
          const batchValorFmt = batchTotal.toFixed(2).replace('.', ',')
          aiResult.reply_message = `Identifiquei ${txToInsert.length} compra(s) no cartão, mas o nome "*${mentionedCard}*" não corresponde a nenhum dos seus cartões cadastrados:\n\n${cardList}\n\nQual deles é o correto? Responda com o número ou nome.\n\n⏳ *Ainda não registrei* — aguardo sua resposta para lançar ${txToInsert.length} transação(ões) totalizando R$${batchValorFmt}.`
          aiResult.action = 'chat'
          // Persist pending batch for deterministic follow-up
          aiResult._pendingTransaction = {
            type: 'card_selection_batch',
            transactions: txToInsert.map((t: any) => ({ amount: t.amount, category: t.category, subcategory: t.subcategory, description: t.description, date: t.date })),
            credit_card_name: mentionedCard,
            available_cards: creditCards.map((c: any) => ({ id: c.id, name: c.name })),
          }
        }
      }

      insertedIds = []
      insertedTxIds = []
      batchDescriptions = []
      // Skip batch inserts if waiting for card clarification
      if (aiResult.action !== 'chat') {
      for (const tx of txToInsert) {
        const txType = tx.type || 'expense'
        const txDate = tx.date || new Date().toISOString().split('T')[0]

        // Apply classification rules — escolhe a regra MAIS ESPECÍFICA (keyword mais longa)
        // que casa, com tie-breaker por correction_count desc. Substitui find().includes()
        // que pegava a primeira ordenação por created_at e ignorava regras melhores.
        const descForRules = (tx.description || '').toLowerCase()
        const ruleTipo = txType === 'income' ? 'receber' : 'pagar'
        const candidateRules = (classificationRules as any[])
          .filter((r: any) => (r.tipo || 'pagar') === ruleTipo && descForRules.includes(String(r.keyword).toLowerCase()))
          .sort((a: any, b: any) => {
            const lenDiff = String(b.keyword).length - String(a.keyword).length
            if (lenDiff !== 0) return lenDiff
            return (b.correction_count || 0) - (a.correction_count || 0)
          })
        const matchedRule = candidateRules[0] || null
        let normalizedTx: any = tx
        try {
          normalizedTx = await normalizeBatchItemForOrg({
            supabase,
            organizationId: phoneUser.orgId || '',
            item: {
              ...tx,
              type: txType === 'income' ? 'income' : 'expense',
              category_display_name: (tx as any).category_display_name ?? null,
              subcategory_display_name: (tx as any).subcategory_display_name ?? null,
            },
          })
        } catch (orgNormalizeError) {
          console.warn('[batch_normalize_org_failed]', JSON.stringify({
            description: tx.description || null,
            category: tx.category || null,
            subcategory: tx.subcategory || null,
            error: orgNormalizeError instanceof Error ? orgNormalizeError.message : String(orgNormalizeError),
          }))
        }
        let txCategoryDisplayName = normalizedTx.category_display_name ?? null
        let txSubcategoryDisplayName = normalizedTx.subcategory_display_name ?? null
        // Paridade com fluxo single (linhas ~10628-10644): regra aprendida vence sobre
        // fallback fraco do normalizador ('outros' / vazio). Não invertemos a precedência
        // quando o normalizador entregou uma categoria forte/específica.
        const normalizedCatRaw = String(normalizedTx.category || '').toLowerCase().trim()
        const isWeakNormalizedCat = !normalizedCatRaw || normalizedCatRaw === 'outros' || normalizedCatRaw === 'outros_receita'
        let finalCategory: string
        let finalSubcategory: string | null
        let finalDescription: string
        if (matchedRule && isWeakNormalizedCat) {
          finalCategory = normalizeCategory(matchedRule.categoria, orgCustomCatNames)
          finalSubcategory = matchedRule.subcategoria || normalizedTx.subcategory || tx.subcategory || null
          finalDescription = matchedRule.fornecedor || tx.description || 'Via WhatsApp'
          // Quando a regra vence, descarta display names herdados do fallback "outros"
          txCategoryDisplayName = null
          txSubcategoryDisplayName = matchedRule.subcategoria ? null : txSubcategoryDisplayName
          console.log(`📏 [batch] rule won over weak normalized cat: "${matchedRule.keyword}" → ${finalCategory}/${finalSubcategory || '-'}`)
        } else {
          finalCategory = normalizedTx.category || normalizeCategory(matchedRule?.categoria || tx.category || 'outros', orgCustomCatNames)
          finalSubcategory = normalizedTx.subcategory || matchedRule?.subcategoria || tx.subcategory || null
          finalDescription = matchedRule?.fornecedor || tx.description || 'Via WhatsApp'
        }
        // Espelha em tx para que confirmação (linha ~11361) e agregador de alertas
        // (linha ~11383) leiam a categoria/subcategoria EFETIVAMENTE persistida, e não
        // o valor cru pré-regra. Sem isso, PRO LAR aparece como "Outros ⚠️" no recibo
        // mesmo após a regra ter ganho na gravação.
        ;(tx as any).category = finalCategory
        ;(tx as any).subcategory = finalSubcategory
        ;(tx as any).description = finalDescription
        ;(tx as any).category_display_name = txCategoryDisplayName
        ;(tx as any).subcategory_display_name = txSubcategoryDisplayName

        if (txType === 'income') {
          // Installment detection for batch income
          const incParcelaAtual = tx.parcela_atual || null
          const incTotalParcelas = tx.total_parcelas || null
          const incHasInstallments = incParcelaAtual && incTotalParcelas && incTotalParcelas > 1
          const incRecurrenceGroupId = incHasInstallments ? crypto.randomUUID() : null

          const isBatchIncomePaid = (tx as any).is_already_paid === true
          const { data: incomeBatchTx, error: incomeBatchTxErr } = await supabase.from('transactions').insert({
            amount: tx.amount,
            category: finalCategory,
            subcategory: finalSubcategory,
            description: finalDescription,
            ai_summary: `Lote: ${finalDescription}`,
            sender_name: msgInfo.senderName || null,
            user_id: resolvedUserId,
            organization_id: phoneUser.orgId || null,
            status: 'approved',
            confidence_score: 0.9,
            source: 'whatsapp',
            raw_message: aiResult.media_transcription || null,
            submitted_by_phone: msgInfo.phone || null,
            approved_at: new Date().toISOString(),
            approved_by: resolvedUserId,
            ...(tx.date ? { created_at: new Date(tx.date).toISOString() } : {}),
          }).select('id').maybeSingle()

          if (incomeBatchTxErr) {
            console.warn(`⚠️ Batch income transaction insert failed: ${incomeBatchTxErr.message}`)
            batchDescriptions.push(`${finalDescription} R$${tx.amount.toFixed(2).replace('.', ',')}`)
            continue
          }
          if (!incomeBatchTx) {
            console.warn('⚠️ Batch income transaction insert returned no rows (RLS may have blocked)')
            continue
          }
          if (!transactionId) transactionId = incomeBatchTx.id
          insertedTxIds.push(incomeBatchTx.id)

          const { data: crData, error: crError } = await supabase.from('contas_receber').insert({
            valor: tx.amount,
            categoria: finalCategory,
            subcategoria: finalSubcategory,
            descricao: finalDescription,
            data_vencimento: txDate,
            ...(isBatchIncomePaid ? { data_recebimento: txDate, status: 'recebido' } : { status: 'pendente' }),
            user_id: resolvedUserId,
            organization_id: phoneUser.orgId || null,
            cliente: finalDescription,
            observacoes: `Registrado via WhatsApp (lote). ${aiResult.media_transcription || ''}`.trim(),
            ...(incHasInstallments ? {
              parcela_atual: incParcelaAtual,
              total_parcelas: incTotalParcelas,
              recurrence_group_id: incRecurrenceGroupId,
              recorrente: true,
              recurrence_frequency: 'mensal',
            } : {}),
            origin_transaction_id: incomeBatchTx.id,
          }).select('id').maybeSingle()

          if (crError) {
            console.warn(`⚠️ Batch contas_receber insert failed: ${crError.message}`)
          } else if (crData) {
            insertedIds.push(crData.id)
            batchDescriptions.push(`${finalDescription} R$${tx.amount.toFixed(2).replace('.', ',')}`)
            if (!contasReceberId) contasReceberId = crData.id
            ;(tx as any)._insertedId = crData.id
            ;(tx as any)._insertedTable = 'contas_receber'
            ;(tx as any).category_display_name = txCategoryDisplayName
            ;(tx as any).subcategory_display_name = txSubcategoryDisplayName
            ;(tx as any)._finalSubcategory = finalSubcategory
            ;(tx as any)._finalSubcategoryDisplayName = txSubcategoryDisplayName

            // Generate future installments for batch income
            if (incHasInstallments && incParcelaAtual < incTotalParcelas) {
              const remainingCount = incTotalParcelas - incParcelaAtual
              let nextDate = txDate
              console.log(`📅 Generating ${remainingCount} future income installments for "${finalDescription}" (${incParcelaAtual}/${incTotalParcelas})`)

              for (let p = 1; p <= remainingCount; p++) {
                const d = new Date(nextDate + 'T00:00:00Z')
                d.setUTCMonth(d.getUTCMonth() + 1)
                nextDate = d.toISOString().split('T')[0]

                const { error: futureErr } = await supabase.from('contas_receber').insert({
                  descricao: finalDescription,
                  valor: tx.amount,
                  categoria: finalCategory,
                  subcategoria: finalSubcategory,
                  data_vencimento: nextDate,
                  status: 'pendente',
                  user_id: resolvedUserId,
                  organization_id: phoneUser.orgId || null,
                  cliente: finalDescription,
                  observacoes: `Parcela ${incParcelaAtual + p}/${incTotalParcelas} — gerada automaticamente via WhatsApp.`,
                  parcela_atual: incParcelaAtual + p,
                  total_parcelas: incTotalParcelas,
                  recurrence_group_id: incRecurrenceGroupId,
                  recorrente: true,
                  recurrence_frequency: 'mensal',
                  auto_generated: true,
                  origin_transaction_id: incomeBatchTx.id, // mesma FK em todas as parcelas da série (delete em cascata)
                })
                if (futureErr) {
                  console.warn(`⚠️ Future income installment ${incParcelaAtual + p}/${incTotalParcelas} insert failed: ${futureErr.message}`)
                }
              }
              console.log(`✅ Generated ${remainingCount} future income installments for "${finalDescription}"`)
            }
          }
        } else {
          // Expense
          const orgType = phoneUser.orgType || 'individual'
          const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)
          const txStatus = (isPersonalOrg || phoneUser.isOrgOwner) ? 'approved' : 'pending'

          // Per-transaction card resolution: check tx.credit_card_name first, fallback to batch-level
          let txCardId = matchedCardId
          let txCardName = matchedCardName
          let txCardClosingDay = matchedCardClosingDay
          let txCardDueDay = matchedCardDueDay
          const perTxCardName = (tx as any).credit_card_name || ''
          if (perTxCardName && creditCards.length > 0) {
            const perMatch = findCardByName(creditCards, perTxCardName)
            if (perMatch) {
              txCardId = perMatch.id
              txCardName = perMatch.name
              txCardClosingDay = perMatch.closing_day || null
              txCardDueDay = (perMatch as any).due_day || null
              console.log(`💳 Per-tx card match: "${perTxCardName}" → ${perMatch.name}`)
            }
          }

          // Credit card items MUST stay 'pendente' — the invoice will be paid in the system
          // Non-card items: only 'pago' if user explicitly said so (is_already_paid)
          const isCardBatchExpense = !!txCardId
          const isBatchAlreadyPaid = !isCardBatchExpense && (tx as any).is_already_paid === true
          const cpStatus = isBatchAlreadyPaid ? 'pago' : 'pendente'

          // Insert into transactions table
          const { data: txData, error: txError } = await supabase.from('transactions').insert({
            amount: tx.amount,
            category: finalCategory,
            subcategory: finalSubcategory,
            description: finalDescription,
            ai_summary: `Lote: ${finalDescription}`,
            sender_name: msgInfo.senderName || null,
            user_id: resolvedUserId,
            organization_id: phoneUser.orgId || null,
            status: txStatus,
            confidence_score: 0.9,
            source: 'whatsapp',
            raw_message: aiResult.media_transcription || null,
            submitted_by_phone: msgInfo.phone || null,
            ...(txStatus === 'approved' ? { approved_at: new Date().toISOString(), approved_by: resolvedUserId } : {}),
            ...(tx.date ? { created_at: new Date(tx.date).toISOString() } : {}),
          }).select('id').maybeSingle()

          if (txError) {
            console.warn(`⚠️ Batch transaction insert failed: ${txError.message}`)
            batchDescriptions.push(`${finalDescription} R$${tx.amount.toFixed(2).replace('.', ',')}`)
            continue
          }
          if (!txData) {
            console.warn('⚠️ Batch transaction insert returned no rows (RLS may have blocked)')
            continue
          }
          if (!transactionId) transactionId = txData.id
          insertedTxIds.push(txData.id)

          // Insert into contas_pagar (with installment support)
          const parcelaAtual = tx.parcela_atual || null
          const totalParcelas = tx.total_parcelas || null
          const hasInstallments = parcelaAtual && totalParcelas && totalParcelas > 1
          const recurrenceGroupId = hasInstallments ? crypto.randomUUID() : null

          // ─── valor_mode: divide total by installments (batch) ─────────────
          const txValorMode = (tx as any).valor_mode || 'total'
          let batchInstallmentAmount = tx.amount
          let batchFirstInstallmentAmount = tx.amount
          if (hasInstallments && txValorMode === 'total' && totalParcelas > 1) {
            batchInstallmentAmount = Math.floor((tx.amount / totalParcelas) * 100) / 100
            const remainder = Math.round((tx.amount - batchInstallmentAmount * totalParcelas) * 100) / 100
            batchFirstInstallmentAmount = Math.round((batchInstallmentAmount + remainder) * 100) / 100
            console.log(`💰 Batch valor_mode=total: R$${tx.amount} ÷ ${totalParcelas} = R$${batchInstallmentAmount}/parcela (1ª: R$${batchFirstInstallmentAmount})`)
          }

          const batchCardResolved = txCardId
            ? resolveCardDueDate({ purchaseDate: txDate, closingDay: txCardClosingDay, dueDay: txCardDueDay })
            : { billing_month: null, data_vencimento: txDate }

          const { data: cpData, error: cpError } = await supabase.from('contas_pagar').insert({
            descricao: finalDescription,
            valor: hasInstallments ? (parcelaAtual === 1 ? batchFirstInstallmentAmount : batchInstallmentAmount) : tx.amount,
            categoria: finalCategory,
            subcategoria: finalSubcategory,
            data_vencimento: batchCardResolved.data_vencimento,
            data_compra: txDate,
            status: cpStatus,
            user_id: resolvedUserId,
            organization_id: phoneUser.orgId || null,
            fornecedor: finalDescription,
            apelido: matchedRule?.apelido || null,
            observacoes: `Registrado via WhatsApp (lote). ${aiResult.media_transcription || ''}`.trim(),
            ...(txCardId ? { credit_card_id: txCardId, forma_pagamento: 'Cartão de Crédito', billing_month: batchCardResolved.billing_month } : {}),
            ...(isBatchAlreadyPaid ? { data_pagamento: txDate } : {}),
            ...(parcelaAtual ? { parcela_atual: parcelaAtual } : {}),
            ...(totalParcelas ? { total_parcelas: totalParcelas } : {}),
            ...(recurrenceGroupId ? { recurrence_group_id: recurrenceGroupId, recorrente: true, recurrence_frequency: 'mensal' } : {}),
            classification_source: 'whatsapp',
            origin_transaction_id: txData.id, // FK pra delete em cascata via /transacoes
          }).select('id, billing_month').maybeSingle()

          if (cpError) {
            console.warn(`⚠️ Batch contas_pagar insert failed: ${cpError.message}`)
          } else if (cpData) {
            insertedIds.push(cpData.id)
            if (!contasPagarId) contasPagarId = cpData.id

            // Store per-tx metadata for confirmation message + last_menu picker
            ;(tx as any)._cardName = txCardName
            ;(tx as any)._cardId = txCardId
            ;(tx as any)._insertedId = cpData.id
            ;(tx as any)._insertedTable = 'contas_pagar'
            ;(tx as any)._billingMonth = cpData.billing_month
            ;(tx as any).category_display_name = txCategoryDisplayName
            ;(tx as any).subcategory_display_name = txSubcategoryDisplayName
            ;(tx as any)._finalSubcategory = finalSubcategory
            ;(tx as any)._finalSubcategoryDisplayName = txSubcategoryDisplayName

            // Generate future installment records if parcela info exists
            if (hasInstallments && parcelaAtual < totalParcelas) {
              const remainingCount = totalParcelas - parcelaAtual
              let nextDate = txDate
              console.log(`📅 Generating ${remainingCount} future installments for "${finalDescription}" (${parcelaAtual}/${totalParcelas})`)

              for (let p = 1; p <= remainingCount; p++) {
                const d = new Date(nextDate + 'T00:00:00Z')
                d.setUTCMonth(d.getUTCMonth() + 1)
                nextDate = d.toISOString().split('T')[0]

                const batchFutureResolved = txCardId
                  ? resolveCardDueDate({ purchaseDate: nextDate, closingDay: txCardClosingDay, dueDay: txCardDueDay })
                  : { billing_month: null, data_vencimento: nextDate }

                const { error: futureErr } = await supabase.from('contas_pagar').insert({
                  descricao: finalDescription,
                  valor: batchInstallmentAmount,
                  categoria: finalCategory,
                  subcategoria: finalSubcategory,
                  data_vencimento: batchFutureResolved.data_vencimento,
                  data_compra: txDate,
                  status: 'pendente',
                  user_id: resolvedUserId,
                  organization_id: phoneUser.orgId || null,
                  fornecedor: finalDescription,
                  apelido: matchedRule?.apelido || null,
                  observacoes: `Parcela ${parcelaAtual + p}/${totalParcelas} — gerada automaticamente via WhatsApp.`,
                  ...(txCardId ? { credit_card_id: txCardId, forma_pagamento: 'Cartão de Crédito', billing_month: batchFutureResolved.billing_month } : {}),
                  parcela_atual: parcelaAtual + p,
                  total_parcelas: totalParcelas,
                  recurrence_group_id: recurrenceGroupId,
                  recorrente: true,
                  recurrence_frequency: 'mensal',
                  auto_generated: true,
                  origin_transaction_id: txData.id, // mesma FK em todas as parcelas da série
                })
                if (futureErr) {
                  console.warn(`⚠️ Future installment ${parcelaAtual + p}/${totalParcelas} insert failed: ${futureErr.message}`)
                }
              }
              console.log(`✅ Generated ${remainingCount} future installments for "${finalDescription}"`)
            }
          }

          // Add to batchDescriptions with card info
          const installLabel = totalParcelas && totalParcelas > 1 ? ` (${totalParcelas}x)` : ''
          const valFmt = hasInstallments && txValorMode === 'total'
            ? (parcelaAtual === 1 ? batchFirstInstallmentAmount : batchInstallmentAmount).toFixed(2).replace('.', ',')
            : tx.amount.toFixed(2).replace('.', ',')
          batchDescriptions.push(`${finalDescription} R$${valFmt}${installLabel}${txCardName ? ` — *${txCardName}*` : ''}`)
        }
      }
      } // end if (aiResult.action !== 'chat') — card clarification guard

      console.log(`✅ Batch insert complete: ${insertedIds.length}/${txToInsert.length} successful`)

      // Build confirmation reply ONLY based on actual insert results
      if (insertedIds.length === 0 && aiResult.action !== 'chat') {
        // Nothing was actually inserted and not waiting for card clarification — error fallback
        aiResult.reply_message = getRandomError('db_error')
      } else if (multiAllowed && insertedIds.length === txToInsert.length) {
        // Standardized batch confirmation: total at top + numbered items + menu hint
        const cardNames = txToInsert.map((t: any) => t._cardName || null).filter(Boolean)
        const uniqueCards = [...new Set(cardNames)]
        const singleCard: string | null = uniqueCards.length === 1 ? ((uniqueCards[0] as string) || matchedCardName) : null

        // Coleta billing_month único (todos os itens com mesmo billing_month → mostra; senão, omite)
        const billingMonths = txToInsert.map((t: any) => t._billingMonth || null).filter(Boolean)
        const uniqueBillingMonths = [...new Set(billingMonths)]
        const singleBillingMonth: string | null = uniqueBillingMonths.length === 1 ? (uniqueBillingMonths[0] as string) : null

        const hasAnyCard = txToInsert.some((t: any) => !!t._cardId)

        const items = txToInsert.map((t: any) => ({
          description: t.description || 'Lançamento',
          amount: t.amount || 0,
          type: t.type === 'income' ? 'income' : 'expense',
          category: (t.category_display_name || t.category) ? displayCategory(t.category_display_name || t.category) : null,
          subcategory: (t._finalSubcategoryDisplayName || t.subcategory_display_name || t._finalSubcategory || t.subcategory) ? displayCategory(t._finalSubcategoryDisplayName || t.subcategory_display_name || t._finalSubcategory || t.subcategory) : null,
          has_card: !!t._cardId,
          card_name: t._cardName || null,
          billing_month: t._billingMonth || null,
          purchase_date: t.purchase_date || (t._cardId ? (t.date || null) : null),
          due_date: t.due_date || t.date || null,
          installment: Number(t.total_parcelas || 1) > 1 ? { current: Number(t.parcela_atual || 1), total: Number(t.total_parcelas || 1) } : null,
        }))
        // Fix 57 — alertas de limite de cartão / orçamento via agregador canônico.
        // Antes faltavam neste ramo legacy (register_multiple): `appendPostRegistrationIntelligence`
        // abaixo só monta itens single, então o lote saía sem ⚠️ orçamento e sem ⚠️ limite
        // de cartão. Reusa `buildBatchAggregatedAlerts` (mesmo helper do confidence-first).
        let batchAlertsText = ''
        try {
          const { buildBatchAggregatedAlerts } = await import('../_shared/buildBatchAggregatedAlerts.ts')
          const alertItems = txToInsert
            .filter((t: any) => t._insertedId)
            .map((t: any) => ({
              id: t._insertedId,
              type: (t.type === 'income' ? 'income' : 'expense') as 'expense' | 'income',
              amount: Number(t.amount || 0),
              category: t.category ?? null,
              category_display_name: t.category_display_name ?? null,
              subcategory: t._finalSubcategory ?? t.subcategory ?? null,
              subcategory_display_name: t._finalSubcategoryDisplayName ?? t.subcategory_display_name ?? null,
              credit_card_id: t._cardId ?? null,
              card_name: t._cardName ?? null,
              billing_month: t._billingMonth ?? null,
              description: t.description ?? null,
            }))
          const aggregated = await buildBatchAggregatedAlerts(supabase, alertItems as any[], {
            organizationId: phoneUser.orgId!,
            phone: msgInfo.phone ?? null,
            today: todayBRT(),
            traceId: null,
            callSite: 'index_legacy_register_multiple',
          })
          batchAlertsText = aggregated.text || ''
        } catch (alertErr) {
          console.warn('[index_legacy_register_multiple] alerts aggregate failed:', (alertErr as Error).message)
        }

        aiResult.reply_message = formatBatchConfirmation(items, {
          cardName: singleCard ?? null,
          billingMonth: singleBillingMonth,
        }) + batchAlertsText + conversationalActionsHint('batch', { hasCard: hasAnyCard })
        console.info('[batch_autocommit_clear_1_or_2_items]', JSON.stringify({ item_count: items.length, has_card: hasAnyCard, single_card: singleCard ?? null, alerts_chars: batchAlertsText.length }))
      } else if (!multiAllowed && insertedIds.length > 0) {
        const tx = txToInsert[0]
        const skippedTxs = aiResult.transactions.slice(1)

        if (skippedTxs.length === 0) {
          // Only 1 transaction detected — recibo padronizado (será reforçado no enforcement final)
          aiResult.reply_message = buildReceipt({
            type: tx.type === 'income' ? 'income' : 'expense',
            amount: tx.amount,
            category: tx.category,
            subcategory: tx.subcategory,
            description: tx.description,
            cardName: matchedCardName,
            isPaid: !!tx.is_already_paid,
          })
        } else {
          // Multiple detected but plan only allows 1 — use centralized helper
          aiResult.reply_message = blockedBatchMessage({
            registered: { description: tx.description || 'Lançamento', amount: tx.amount || 0 },
            skipped: skippedTxs.map((s: any) => ({ description: s.description || 'item', amount: s.amount || 0 })),
            cardName: matchedCardName,
          })
        }
      } else if (insertedIds.length < txToInsert.length) {
        const totalAmount = txToInsert.slice(0, insertedIds.length).reduce((sum: number, t: any) => sum + (t.amount || 0), 0)
        const valorFmt = totalAmount.toFixed(2).replace('.', ',')
        const failedItems = txToInsert.slice(insertedIds.length).map((t: any) => `• ${t.description || 'item'} — R$${(t.amount || 0).toFixed(2).replace('.', ',')}`).join('\n')
        aiResult.reply_message = `✅ Consegui registrar ${insertedIds.length} de ${txToInsert.length} transações (R$${valorFmt})!\n\n⚠️ Estes itens não foram registrados:\n${failedItems}\n\nMe reenvia esses itens em alguns segundos que eu resolvo!`
      }

      // ─── recordLastEntry for batch — last item is the editable target ───
      // ─── recordLastMenu for batch — habilita picker direto via [1-5] ───
      if (insertedIds.length > 0 && phoneUser.orgId) {
        try {
          const lastIdInBatch = insertedIds[insertedIds.length - 1]
          const lastTx = txToInsert[insertedIds.length - 1] || txToInsert[0]
          const tbl = (lastTx?.type === 'income' ? 'contas_receber' : 'contas_pagar') as 'contas_pagar' | 'contas_receber'

          // Coleta itens do batch com metadata completa pro picker [1] Editar item, [2] Cancelar item, etc.
          const batchItems = txToInsert
            .filter((t: any) => t._insertedId)
            .map((t: any) => ({
              id: t._insertedId,
              table: t._insertedTable || 'contas_pagar',
              description: t.description || 'Lançamento',
              amount: t.amount || 0,
              has_card: !!t._cardId,
              card_id: t._cardId || null,
              card_name: t._cardName || null,
              billing_month: t._billingMonth || null,
              category: t.category ?? null,
              subcategory: t._finalSubcategory ?? null,
            }))

          await recordLastEntry(supabase, msgInfo.phone, phoneUser.orgId, {
            id: lastIdInBatch,
            table: tbl,
            snapshot: {
              descricao: lastTx?.description || 'Lançamento',
              valor: lastTx?.amount || 0,
              categoria: lastTx?.category,
              subcategoria: lastTx?._finalSubcategory ?? lastTx?.subcategory,
              user_id: phoneUser.userId || keyData.user_id,
              created_at: new Date().toISOString(),
              batch_size: insertedIds.length,
              batch_items: batchItems,
            },
          })

          // Persist menu numerado [1-5] pra resolveMenuChoice (Pipeline V2) +
          // pro novo handler de batch_action no interceptor legacy.
          const hasAnyCard = batchItems.some((b: any) => b.has_card)
          const batchMenuOptions: LastMenuOption[] = [
            { n: 1, action: 'batch_edit', label: 'Editar item' },
            { n: 2, action: 'batch_cancel', label: 'Cancelar item' },
            { n: 3, action: 'batch_change_category', label: 'Mudar categoria' },
            { n: 4, action: 'batch_change_subcategory', label: 'Mudar subcategoria' },
          ]
          if (hasAnyCard) {
            batchMenuOptions.push({ n: 5, action: 'batch_move_invoice', label: 'Mover pra outra fatura' })
          }
          await recordLastMenu(supabase, msgInfo.phone, phoneUser.orgId, {
            source: 'batch_recorded',
            options: batchMenuOptions,
          })
        } catch (e) {
          console.warn('⚠️ recordLastEntry/recordLastMenu (batch) failed:', e instanceof Error ? e.message : e)
        }
      }
    }

    if (phoneUser.orgId && aiResult.reply_message) {
      const singlePostRegItems: Array<{
        id?: string | null
        type: 'expense' | 'income'
        amount: number
        category?: string | null
        subcategory?: string | null
        credit_card_id?: string | null
        credit_card_name?: string | null
        credit_limit?: number | null
        billing_month?: string | null
        description?: string | null
      }> = []

      if (contasPagarId) {
        const matchedCardInfo = aiResult.credit_card_name
          ? findCardByName(creditCards || [], aiResult.credit_card_name)
          : null
        singlePostRegItems.push({
          id: contasPagarId,
          type: 'expense',
          amount: Number(aiResult.amount || 0),
          category: aiResult.category || null,
          subcategory: aiResult.subcategory || null,
          credit_card_id: matchedCardInfo?.id || null,
          credit_card_name: matchedCardInfo?.name || aiResult.credit_card_name || null,
          credit_limit: matchedCardInfo?.credit_limit != null ? Number(matchedCardInfo.credit_limit) : null,
          billing_month: aiResult.billing_month || null,
          description: aiResult.description || null,
        })
      }

      if (contasReceberId) {
        singlePostRegItems.push({
          id: contasReceberId,
          type: 'income',
          amount: Number(aiResult.amount || 0),
          category: aiResult.category || null,
          subcategory: aiResult.subcategory || null,
          description: aiResult.description || null,
        })
      }

      if (singlePostRegItems.length > 0) {
        try {
          let usageWarning = null
          if (waLimit > 0) {
            const { data: usageCounter } = await supabase
              .from('usage_counters')
              .select('whatsapp_count')
              .eq('organization_id', phoneUser.orgId)
              .eq('period', currentMonthBRT())
              .maybeSingle()
            const estimatedCurrentCount = Number(usageCounter?.whatsapp_count || 0)
            usageWarning = buildUsageWarning(
              Math.round((estimatedCurrentCount / waLimit) * 100),
              waLimit,
              phoneUser.userName || msgInfo.senderName || '',
            )
          }
          const enriched = await appendPostRegistrationIntelligence({
            supabase,
            organizationId: phoneUser.orgId,
            phone: msgInfo.phone,
            reply: aiResult.reply_message,
            userId: phoneUser.userId,
            items: singlePostRegItems,
            usageWarning,
          })
          aiResult.reply_message = enriched.reply
          if (enriched.menu?.length) contextualMenuToPersist = { source: 'budget_alert', options: enriched.menu }
          if (enriched.budgetAlertMeta) {
            contextualBudgetMetaToPersist = enriched.budgetAlertMeta
            ;(aiResult as any)._budgetAlert = enriched.budgetAlertMeta
          }
        } catch (alertErr) {
          console.warn('⚠️ unified post-registration intelligence failed:', alertErr instanceof Error ? alertErr.message : alertErr)
        }
      }
    }

    // 8. Save conversation history
    let userContentForHistory = msgInfo.text || `[${msgInfo.type}]`
    if (aiResult.media_transcription && (msgInfo.type === 'audio' || msgInfo.type === 'image')) {
      userContentForHistory = `[${msgInfo.type}] ${aiResult.media_transcription}`
    }

    const batchMeta: any = {}
    if (aiResult.action === 'register_multiple' && insertedIds.length > 1) {
      batchMeta.batch_ids = insertedIds
      batchMeta.batch_tx_ids = insertedTxIds
      batchMeta.batch_descriptions = batchDescriptions
    }

    // Append pending card CTA if card was not found
    if (aiResult._pendingCardCTA && aiResult.reply_message) {
      aiResult.reply_message += aiResult._pendingCardCTA
    }

    // Final safety net: if reply_message is still empty after all processing, generate generic
    if (!aiResult.reply_message) {
      aiResult.reply_message = msgInfo.type === 'image'
        ? renderImageProcessingFallback({ kind: 'processing_failed' })
        : 'Recebi sua mensagem! Se era um lançamento, me envia o valor que eu registro. Se era uma dúvida, pode perguntar de novo que te ajudo!'
      console.log('⚠️ reply_message still empty before send — ultimate fallback applied')
    }

    // ─── FONTE ÚNICA DE VERDADE: recibo padronizado para TODO registro ───
    // Para register/register_income, o backend SEMPRE reconstrói o reply_message
    // a partir dos dados estruturados do aiResult, descartando o texto livre da IA.
    // Isso elimina:
    //   - linhas únicas achatadas ("💸 *Despesa registrada*: R$X em ...")
    //   - frases bordão ("Se for receita, me responde...")
    //   - variação de formato entre fluxos (texto, imagem, áudio, cartão)
    const blockSingleReceipt = shouldPromoteBatchDraft({
      parsedBatch,
      aiAction: aiResult.action,
      aiTransactions: Array.isArray(aiResult.transactions) ? aiResult.transactions : null,
      aiDescription: aiResult.description || null,
    })
    const isSingleRegister = !blockSingleReceipt && (aiResult.action === 'register' || aiResult.action === 'register_income')
      && aiResult.amount > 0
    let persistedSingleSnapshot: Record<string, unknown> | null = null
    if (isSingleRegister) {
      const isIncome = aiResult.type === 'income' || aiResult.action === 'register_income'
      const persistedId = (isIncome ? contasReceberId : contasPagarId) || null
      if (persistedId) {
        try {
          const persisted = await buildPersistedSingleReceipt({
            supabase,
            table: isIncome ? 'contas_receber' : 'contas_pagar',
            id: persistedId,
            fallback: {
              type: isIncome ? 'income' : 'expense',
              amount: aiResult.amount,
              category: aiResult.category,
              subcategory: aiResult.subcategory,
              description: aiResult.description,
              cardName: aiResult.credit_card_name || null,
              billingMonth: aiResult.billing_month || null,
              dueDate: aiResult.due_date || aiResult.payment_date || null,
              isPaid: !!aiResult.is_already_paid,
              isRecurring: !!aiResult.is_recurring,
              installment: (aiResult.installment_total && aiResult.installment_total > 1)
                ? {
                  current: aiResult.installment_current || 1,
                  total: aiResult.installment_total,
                  amountTotal: aiResult.amount,
                  amountPerInstallment: aiResult.installment_amount ?? (aiResult.amount / aiResult.installment_total),
                }
                : null,
            },
          })
          aiResult.reply_message = persisted.receipt
          persistedSingleSnapshot = persisted.snapshot
        } catch (receiptErr) {
          console.warn('⚠️ persisted single receipt fallback failed:', receiptErr instanceof Error ? receiptErr.message : receiptErr)
        }
      }
      if (!aiResult.reply_message) {
        aiResult.reply_message = buildReceipt({
          type: isIncome ? 'income' : 'expense',
          amount: aiResult.amount,
          category: aiResult.category,
          subcategory: aiResult.subcategory,
          description: aiResult.description,
          cardName: aiResult.credit_card_name || null,
          billingMonth: aiResult.billing_month || null,
          dueDate: aiResult.due_date || aiResult.payment_date || null,
          isPaid: !!aiResult.is_already_paid,
          isRecurring: !!aiResult.is_recurring,
          installment: (aiResult.installment_total && aiResult.installment_total > 1)
              ? {
                current: aiResult.installment_current || 1,
                total: aiResult.installment_total,
                amountTotal: aiResult.amount,
                amountPerInstallment: aiResult.installment_amount ?? (aiResult.amount / aiResult.installment_total),
              }
            : null,
        })
      }
      console.log(`🧾 Recibo padronizado aplicado (${isIncome ? 'income' : 'expense'})`)
    }

    // Para register_multiple (caso restou 1 item após gating), também reforça menu
    const alreadyHasBatchHint = aiResult.reply_message && aiResult.reply_message.includes('Pra ajustar algum item')
    if (aiResult.action === 'register_multiple' && aiResult.reply_message && !alreadyHasBatchHint) {
      aiResult.reply_message = ensureRegisterMenu(aiResult.reply_message)
    }


    // ─── LAST-MILE SANITIZATION: nada de sintaxe técnica vai pro WhatsApp ───
    // Para registros, o buildReceipt acima já gerou texto limpo. Para conversation/
    // ask_clarification/query, ainda pode haver vazamento — sanitiza aqui.
    if (aiResult.reply_message) {
      const before = aiResult.reply_message
      if (isLeakedTechnicalText(before)) {
        const cleaned = sanitizeOutgoingText(before)
        aiResult.reply_message = cleaned ||
          'Recebi sua mensagem, mas tive um problema interno ao formular a resposta. Pode reenviar de outra forma?'
        console.warn('🚨 Sanitized leaked technical text before send. Original:', before.slice(0, 200))
      }
    }

    if (phoneUser.orgId && (contasPagarId || contasReceberId)) {
      try {
        const tbl = contasPagarId ? 'contas_pagar' as const : 'contas_receber' as const
        const id = contasPagarId || contasReceberId!
        await recordLastEntry(supabase, msgInfo.phone, phoneUser.orgId, {
          id,
          table: tbl,
          snapshot: persistedSingleSnapshot || {
            descricao: aiResult.description,
            valor: aiResult.amount,
            categoria: aiResult.category,
            subcategoria: aiResult.subcategory,
            credit_card_id: aiResult.credit_card_id || null,
            credit_card_name: aiResult.credit_card_name || null,
            billing_month: aiResult.billing_month || null,
            data_compra: aiResult.date || null,
            data_vencimento: aiResult.due_date || aiResult.payment_date || null,
            user_id: phoneUser.userId || keyData.user_id,
            created_at: new Date().toISOString(),
          },
        })
      } catch (recErr) {
        console.warn('⚠️ recordLastEntry failed (non-fatal):', recErr instanceof Error ? recErr.message : recErr)
      }
    }

    if (phoneUser.orgId && contextualMenuToPersist?.options?.length) {
      try {
        await recordLastMenu(supabase, msgInfo.phone, phoneUser.orgId, contextualMenuToPersist)
      } catch (menuErr) {
        console.warn('⚠️ contextual recordLastMenu failed (non-fatal):', menuErr instanceof Error ? menuErr.message : menuErr)
      }
    }

    // Send final reply to user via WhatsApp — BEFORE saving to DB
    let deliverySuccess = true
    if (aiResult.reply_message && !replySent) {
      // STALE-RESPONSE GUARD: if the user has already sent a NEWER inbound message
      // since this job was queued, drop the reply silently to avoid out-of-context
      // answers landing in the chat after the user moved on.
      let dropStale = false
      try {
        const jobOriginIso = (body as any)?.created_at || null
        if (jobOriginIso && msgInfo.phone) {
          const ageMs = Date.now() - new Date(jobOriginIso).getTime()
          // Only check if this job has been pending for more than 30s — fast jobs never overlap
          if (ageMs > 30_000) {
            const { data: newerInbound } = await supabase
              .from('whatsapp_conversations')
              .select('id, created_at')
              .eq('phone', msgInfo.phone)
              .eq('role', 'user')
              .gt('created_at', jobOriginIso)
              .order('created_at', { ascending: false })
              .limit(1)
            if (newerInbound && newerInbound.length > 0) {
              dropStale = true
              console.log(`🗑️ Dropping stale reply: user sent newer message at ${newerInbound[0].created_at} (job age: ${Math.round(ageMs/1000)}s)`)
            }
          }
        }
      } catch (staleErr) {
        console.warn('⚠️ stale-response check failed (sending anyway):', staleErr instanceof Error ? staleErr.message : staleErr)
      }

      if (dropStale) {
        deliverySuccess = false
        replySent = true
        if (msgInfo.type === 'audio' || msgInfo.type === 'image') {
          console.warn('[media_delivery_failed]', JSON.stringify({ phone: msgInfo.phone, type: msgInfo.type, reason: 'stale_reply_dropped' }))
        }
      } else {
        try {
          const __preSendT0 = Date.now()
          const __traceIdForMark = (globalThis as any).__currentTraceId ?? null
          try {
            const { mark: __mk } = await import('../_shared/observability/mark.ts')
            __mk({ trace_id: __traceIdForMark } as any, 'pre_render_gap', { latency_ms: 0, note: 'legacy_final_pre_deliver', type: msgInfo.type })
          } catch { /* noop */ }
          const delivery = (msgInfo.type === 'audio' || msgInfo.type === 'image')
            ? await deliverReplyWithFallback({
                instance: msgInfo.instance || '',
                phone: msgInfo.phone,
                primaryReply: aiResult.reply_message,
                fallbackReply: buildMediaContinuityFallback({ type: msgInfo.type, reason: 'delivery_failed' }),
                turnKey: messageId || __traceIdForMark || null,
                quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)),
              })
            : { delivered: (await sendOnceOutbound({ instance: msgInfo.instance || '', phone: msgInfo.phone, text: aiResult.reply_message, kind: 'final_receipt', messageId })).ok, deliveredText: aiResult.reply_message, usedFallback: false }
          try {
            const { mark: __mk } = await import('../_shared/observability/mark.ts')
            __mk({ trace_id: __traceIdForMark } as any, 'post_render_before_send', {
              latency_ms: Date.now() - __preSendT0,
              delivered: delivery.delivered,
              used_fallback: delivery.usedFallback,
              path: msgInfo.type === 'audio' || msgInfo.type === 'image' ? 'legacy_media' : 'legacy_text',
            })
          } catch { /* noop */ }
          deliverySuccess = delivery.delivered
          aiResult.reply_message = delivery.deliveredText
          replySent = true
          if (!delivery.delivered) {
            console.error('🔴 Reply delivery FAILED — will be saved for retry')
            if (msgInfo.type === 'audio' || msgInfo.type === 'image') {
              console.warn('[media_delivery_failed]', JSON.stringify({ phone: msgInfo.phone, type: msgInfo.type, reason: 'send_failed' }))
            }
          } else {
            if (delivery.usedFallback && (msgInfo.type === 'audio' || msgInfo.type === 'image')) {
              console.info('[media_fallback_rendered]', JSON.stringify({ phone: msgInfo.phone, type: msgInfo.type, reason: 'delivery_retry' }))
            }
            console.log('💬 Reply sent to user via WhatsApp')
          }
        } catch (sendErr) {
          deliverySuccess = false
          console.error('🔴 Reply delivery ERROR — will be saved for retry:', sendErr instanceof Error ? sendErr.message : sendErr)
          if (msgInfo.type === 'audio' || msgInfo.type === 'image') {
            console.warn('[media_delivery_failed]', JSON.stringify({ phone: msgInfo.phone, type: msgInfo.type, reason: 'send_exception' }))
          }
        }
      }
    }

    // Fase 3 IA-first: quando ação é ask_clarification, persiste pending_clarification
    // com a pergunta exata + campo esperado, pra próximo turno o Intent Classifier
    // entender que a mensagem do user é RESPOSTA à pergunta (não classificação cega).
    const isAskClarification = aiResult.action === 'ask_clarification'
    const pendingTxForClarif = aiResult._pendingTransaction
    const pendingClarification = isAskClarification && pendingTxForClarif
      ? {
          question_asked: String(aiResult.reply_message || '').slice(0, 500),
          // Heurística: se há installments > 1 no pending, espera valor_mode; senão type.
          // (A IA pode sobrescrever isso passando explicitamente no futuro.)
          awaiting_field: (pendingTxForClarif?.total_parcelas && Number(pendingTxForClarif.total_parcelas) > 1)
            ? 'valor_mode'
            : 'type',
          field_hint: (pendingTxForClarif?.total_parcelas && Number(pendingTxForClarif.total_parcelas) > 1)
            ? 'total | per_installment'
            : 'expense | income',
          asked_at: new Date().toISOString(),
          attempt: 1,
        }
      : undefined

    await saveConversation(
      supabase, msgInfo.phone, phoneUser.orgId,
      userContentForHistory, aiResult.reply_message || 'Pronto! ✅',
      msgInfo.type === 'text' ? null : msgInfo.type,
      {
        ...(transactionId ? { transaction_id: transactionId, amount: aiResult.amount } : {}),
        ...(contasPagarId ? { contas_pagar_id: contasPagarId } : {}),
        ...(contasReceberId ? { contas_receber_id: contasReceberId } : {}),
        action: (aiResult as any)._budgetAlert ? 'budget_alert' : aiResult.action,
        type: aiResult.type || 'expense',
        ...(aiResult.media_transcription ? { media_transcription: aiResult.media_transcription } : {}),
        ...(transactionId ? { interaction_status: 'resolved' } : {}),
        ...(aiResult._pendingTransaction ? { pending_transaction: aiResult._pendingTransaction } : {}),
        ...(pendingClarification ? { pending_clarification: pendingClarification } : {}),
        ...((contextualBudgetMetaToPersist || (aiResult as any)._budgetAlert) ? { budget_alert: contextualBudgetMetaToPersist || (aiResult as any)._budgetAlert } : {}),
        ...batchMeta,
        ...(messageId ? { outbound_quote: outboundQuote(messageId, (body as any)?.data?.key?.remoteJid || (body as any)?.key?.remoteJid, Boolean(msgInfo.fromMe)) } : {}),
        ...(msgInfo.instance ? { instance: msgInfo.instance } : {}),
      },
      messageId || undefined,
      deliverySuccess
    )

    // 9. Update api key last used
    await supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyData.id)

    // 10. Log success
    const interimSent = interimTimer.wasFired()
    // Fire-and-forget success log (non-blocking)
    supabase.from('webhooks_log').insert({
      api_key_id: keyData.id, organization_id: keyData.organization_id,
      status_code: 200, ip_address: ip,
      payload: { phone: msgInfo.phone, type: msgInfo.type, action: aiResult.action, txType: aiResult.type || 'expense', amount: aiResult.amount || 0, interim_sent: interimSent },
    }).then(() => {}, () => {})

    // 11. Cancel interim timer, stop typing, and return response
    interimTimer.cancel()
    typing.stop()
    return new Response(JSON.stringify({
      success: true,
      action: aiResult.action,
      reply_message: aiResult.reply_message,
      transaction_id: transactionId,
      extracted: {
        amount: aiResult.amount || 0,
        category: aiResult.category || null,
        description: aiResult.description || null,
        confidence_score: aiResult.confidence_score || 0,
        type: aiResult.type || 'expense',
        media_transcription: aiResult.media_transcription || null,
      },
    }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  } catch (e) {
    interimTimer?.cancel?.()
    typing?.stop?.()
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    const errStack = e instanceof Error ? e.stack : ''
    console.error('❌ process-whatsapp error:', errMsg, '\nStack:', errStack)

    let errorUserName = ''
    let errorPhone = ''
    let errorInstance = ''
    try {
      const msgInfoForError = extractMessageInfo(body)
      errorPhone = msgInfoForError.phone || ''
      errorInstance = msgInfoForError.instance || ''
      const phoneUserForError = await resolvePhoneUser(supabase, msgInfoForError.phone || '', keyData.organization_id)
      errorUserName = phoneUserForError.userName || msgInfoForError.senderName || ''
    } catch (_) { /* ignore */ }

    const namePrefix = errorUserName ? `${errorUserName}, ` : ''
    let replyMessage = `${namePrefix}${getRandomError('ai_gateway')}`
    let statusCode = 500

    if (errMsg === 'RATE_LIMITED') {
      replyMessage = `${namePrefix}${getRandomError('rate_limit_technical')}`
      statusCode = 429
    } else if (errMsg.includes('media') || errMsg.includes('INVALID_IMAGE') || errMsg.includes('download')) {
      replyMessage = `${namePrefix}não consegui ler essa imagem com clareza. Pode enviar uma foto mais nítida ou descrever o conteúdo por texto?`
    }

    // Send error message via WhatsApp — deduplicate (max 1 error msg per phone per 60s)
    // Queue mode: only send to user on the LAST attempt; otherwise let the worker retry silently
    const queueMode = req.headers.get('x-queue-mode') === 'true'
    const queueAttempt = parseInt(req.headers.get('x-queue-attempt') || '0', 10) || 0
    const queueMaxAttempts = parseInt(req.headers.get('x-queue-max-attempts') || '0', 10) || 0
    const isLastAttempt = !queueMode || (queueMaxAttempts > 0 && queueAttempt >= queueMaxAttempts)

    if (errorPhone && errorInstance && isLastAttempt) {
      try {
        const { data: recentErrMsgs } = await supabase.from('whatsapp_conversations')
          .select('id')
          .eq('phone', errorPhone)
          .eq('role', 'assistant')
          .gte('created_at', new Date(Date.now() - 60000).toISOString())
          .ilike('content', '%contratempo técnico%')
          .limit(1)

        if (!recentErrMsgs || recentErrMsgs.length === 0) {
          await sendOnceOutbound({ instance: errorInstance, phone: errorPhone, text: replyMessage, kind: 'final_error', messageId: null })
          console.log('💬 Error message sent to user via WhatsApp')
        } else {
          console.log('🔇 Skipping duplicate error message (sent < 60s ago)')
        }
      } catch (sendErr) {
        console.warn('⚠️ Failed to send error message:', sendErr instanceof Error ? sendErr.message : sendErr)
      }
    } else if (queueMode && !isLastAttempt) {
      console.log(`🔁 Queue retry pending (attempt ${queueAttempt}/${queueMaxAttempts}) — suppressing user-facing error message`)
    }

    // PR-4 Fix #1 — Anti-[mensagem perdida] silencioso.
    // Quando o pipeline crasha antes de saveConversation, o placeholder fica
    // como '__processing__' e o cron de cleanup vira '[mensagem perdida]'
    // 10 min depois. Aqui finalizamos o placeholder com o conteúdo real do
    // usuário (texto/mídia descritiva) E registramos em whatsapp_dlq pra
    // auditoria. Tudo best-effort: nenhuma exceção aqui pode bloquear a
    // resposta de erro pro usuário.
    try {
      const messageKeyForError = (body?.key || body?.data?.key || {}) as { id?: string }
      const messageIdForError = messageKeyForError.id || null
      if (messageIdForError && errorPhone) {
        const msgInfoForPlaceholder = (() => { try { return extractMessageInfo(body) } catch { return null as any } })()
        const realContent = (msgInfoForPlaceholder?.text || '').trim()
          || (msgInfoForPlaceholder?.mediaUrl ? `[${msgInfoForPlaceholder.type || 'media'}] ${msgInfoForPlaceholder.mediaUrl}` : '')
          || '[mensagem perdida]'
        await supabase.from('whatsapp_conversations')
          .update({ content: realContent })
          .eq('message_id', messageIdForError)
          .eq('content', '__processing__')
      }
    } catch (placeholderErr) {
      console.warn('⚠️ Failed to finalize __processing__ placeholder:', placeholderErr instanceof Error ? placeholderErr.message : placeholderErr)
    }

    try {
      await supabase.from('whatsapp_dlq').insert({
        organization_id: keyData.organization_id || null,
        phone: errorPhone || null,
        raw_payload: body,
        failure_reason: errMsg.slice(0, 500),
        failure_stage: 'pre_flush',
        attempts: queueAttempt || 0,
      })
    } catch (dlqErr) {
      console.warn('⚠️ Failed to insert into whatsapp_dlq:', dlqErr instanceof Error ? dlqErr.message : dlqErr)
    }

    await supabase.from('webhooks_log').insert({
      api_key_id: keyData.id, organization_id: keyData.organization_id,
      status_code: statusCode, error_message: errMsg, ip_address: ip, payload: body,
    })

    return new Response(JSON.stringify({
      success: false, error: errMsg, reply_message: replyMessage,
    }), { status: statusCode, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  } finally {
    // Libera o turn-lock idempotente sempre — sucesso, erro ou early-return.
    if (turnLockKey && turnLockHolder) {
      try {
        await supabase.rpc('release_turn_lock', { p_key: turnLockKey, p_holder: turnLockHolder })
        console.log('[turn_lock_released_pipeline]', JSON.stringify({ key: turnLockKey }))
      } catch (releaseErr) {
        console.warn('[turn_lock_release_failed]', String((releaseErr as Error)?.message || releaseErr))
      }
    }
    // Onda Zero — emite webhook.ack pro flushTurn captar webhook_ack_ms.
    // Usa __currentTraceId (setado após cada pipeline) — se ausente, vira só log.
    try {
      const { mark } = await import('../_shared/observability/mark.ts')
      const _tid = (globalThis as any).__currentTraceId ?? null
      mark({ trace_id: _tid } as any, 'webhook.ack', {
        latency_ms: Date.now() - __turnT0,
        cold_boot: __coldBoot,
      })
    } catch { /* noop */ }
    __turnMark('done')
  }
})
