/**
 * Orquestrador único do WhatsApp.
 *
 * Caminho linear e terminal:
 * mídia crua → acesso → envelope → uma IA → commit/consulta/resposta.
 * Não importa V2/V3, não possui pré-rota classificatória e nunca faz fallback.
 */
import { loadMemberScope, MEMBER_SCOPE_QUERY_NOTICE } from '../_shared/whatsapp/memberScope.ts'
import { lifecycleMenuReply, lifecycleChoiceByNumber, consumeLifecycleMenu } from '../_shared/lifecycle/menuReply.ts'
import { buildInvoiceChoiceQuestion, INVOICE_CHOICE_PREFIX, invoiceChoiceByNumber, persistInvoiceChoice, settleInvoiceChoice, takeInvoiceChoice } from './pipeline/invoiceChoice.ts'
import { computeBurstFacts, loadHeldBurstTurns, renderBurstSummary } from '../_shared/whatsapp/burstSummary.ts'
import { buildPostRegistrationAlerts, type PostRegAlertEntry } from '../_shared/postRegistrationAlerts.ts'
import { formatAlertBlock } from '../_shared/messages.ts'
import { todayBRT } from '../_shared/dateUtils.ts'
import { applyAgendaRequest, loadAgendaContext, type AgendaOutcome } from '../_shared/agenda/agendaWrite.ts'
import { renderAgendaBatch } from '../_shared/agenda/agendaCopy.ts'
import { settleEntry, renderSettleReply, renderSettleBatch, SETTLE_CAPABILITIES, type SettleCapability, type SettleOutcome } from './pipeline/settleEntry.ts'
import { buildStatusEducationHint, buildStatusPreferenceNotice } from '../_shared/whatsapp/waStatusResolution.ts'
import { createReceiptFooter } from '../_shared/whatsapp/receiptFooter.ts'
import { incomeDowngradeNotice } from '../_shared/whatsapp/directionNotice.ts'
import { buildPrintedTotalGapNotice } from '../_shared/whatsapp/printedTotalNotice.ts'
import { composeSavingsAdvice } from '../_shared/savingsAdvisor.ts'
import { discoverTipCandidate } from '../_shared/whatsapp/discoverTips.ts'
import { getWaStatusDefault } from '../_shared/whatsapp/waStatusDefault.ts'
import { newTraceContext, persistTrace, timeStage } from './observability/tracing.ts'
import { captureCaseIfNeeded } from './observability/caseCapture.ts'
import { checkAccess } from './pipeline/gate.ts'
import { resolveBlockedAccessReply } from './pipeline/blockedAccessReply.ts'
import { checkPoolBeforeAI } from '../_shared/pool/checkPool.ts'
import { maybeBuildPoolUsageNotice, resolvePoolExhaustedReply } from '../_shared/pool/whatsappPoolNotice.ts'
import {
  buildContextEnvelope,
  findOpenQuestion,
  MENU_OPTION_IDS,
  type ContextEnvelope,
  type MediaTarget,
  type NumberedEntry,
} from './pipeline/contextEnvelope.ts'
import { resolveQuotedTarget } from './pipeline/quotedTarget.ts'
import { resolveQuotedMedia, resolveRecentMedia, synthesizeReading } from './pipeline/mediaCompanion.ts'

import {
  consumeMediaDedupMenu,
  grantForceBypassAndReplay,
  mediaDedupLabel,
} from '../_shared/whatsapp/mediaDedupNotifier.ts'

import { resolveTurn, quoteLooksLikeMoney, noAmountCoverageGaps } from './pipeline/turnResolver.ts'
import { mapTurnPlanToIntent, planIsSafeToExecute } from './pipeline/turnExecutor.ts'
import { commitTurnPlan } from './pipeline/turnCommitter.ts'
import { authorizeTurnPlan, detectAmbiguousSameAmountEdit } from './pipeline/turnPlanPolicy.ts'
import { executeIntent } from './pipeline/execute/index.ts'
import { renderAccessBlock, renderAccountExitReply, URLS, renderAppRedirect, renderQueryResult, renderStatusAck, renderTurnAppOnlyRedirect, withRenderCurrency } from './pipeline/render.ts'
import { isAccountExitCapability, type AccountExitCapability } from '../_shared/whatsapp/turnContract.ts'
import { parseAudioDataUri } from './pipeline/audioPayload.ts'
import {
  changesFromSnapshot,
  describeUndo,
  describeUndoBatch,
  extractUndoSnapshots,
  findUndoCandidate,
  recordTurnMemory,
  snapshotEntry,
} from './pipeline/turnMemory.ts'
import {
  buildCardEnrollmentHint,
  buildPaymentMethodEnrollmentHint,
  detectPaymentMethodMention,
  detectUnregisteredIssuer,
} from './pipeline/cardEnrollmentHint.ts'
import { claimNotice } from '../_shared/whatsapp/noticeMemory.ts'
import { buildContextualEditHint } from '../_shared/whatsapp/contextualHints.ts'

import {
  buildClassificationHonestyNote,
  buildEditFieldQuestion,
  buildEditFieldUnresolvedReply,
  clearEditFieldSlot,
  loadEditFieldSlot,
  persistEditFieldQuestion,
  resolveEditFieldByNumber,
} from './pipeline/editFieldQuestion.ts'


import {
  applyCardChoice,
  buildCardQuestion,
  persistCardQuestion,

  loadCardChoiceSlot,
  resolveCardChoiceByNumber,
  CARD_CHOICE_OPTION_PREFIX,
} from './pipeline/cardQuestion.ts'

import {
  applySubcategoryChoice,
  buildClassificationDisputeQuestion,
  loadSubcategoryChoiceSlot,
  persistClassificationDisputeQuestion,
  resolveSubcategoryChoiceByNumber,
} from './pipeline/classificationDispute.ts'

import {
  applyStatusDecision,
  buildStatusDecisionQuestion,
  loadStatusDecisionSlot,
  persistStatusDecisionQuestion,
  resolveStatusDecisionByNumber,
  statusDecisionFailureNotice,
  statusDecisionSavedNotice,
} from './pipeline/statusDecisionQuestion.ts'
import { readStatusDecision } from '../_shared/whatsapp/statusDecision.ts'
import {
  applyDuplicateChoice,
  buildDuplicateQuestion,
  duplicateAppliedNotice,
  loadDuplicateSlot,
  persistDuplicateQuestion,
  resolveDuplicateByNumber,
} from './pipeline/duplicateQuestion.ts'




import {
  createWhatsappReviewSession,
  formatWhatsappRegisteredReviewMessage,
} from '../_shared/whatsappReview.ts'
// Planos v9 / E3 — `chargeDynamicCreditsV3` removido: o turno é cobrado uma
// única vez por `debit_units` (via `meterAiCost` em cada estágio).
import { getTurnCostSummary } from '../_shared/aiCostMeter.ts'
import { HONEST_FAILURE_NOTICE, editNothingChangedNotice, cardCreditUnprovenNotice, cancelTargetNotFoundNotice, amountUnanchoredNotice, coverageIncompleteNotice, sameAmountEditClarificationNotice } from '../_shared/whatsapp/failureNotice.ts'
import { isNeutralTitle, isGenericClassification } from '../_shared/whatsapp/neutralTitle.ts'
import { createSeparateNoticeSlot } from '../_shared/whatsapp/separateNotice.ts'


export interface UnifiedPipelineInput {
  supabase: any
  phone: string
  message_type?: 'text' | 'audio' | 'image'
  raw_message: string
  message_text?: string
  media_data_uri?: string
  /** Rajada do mesmo turno humano: todas as mídias, na ordem de envio. */
  media_data_uris?: string[]
  media_inputs?: Array<{ seq: number; message_id: string }>
  /** I.12d: textos que chegaram em mensagem separada da mídia (mesmo turno). */
  separate_texts?: Array<{ seq: number; text: string }>
  /** I.12d: legenda escrita NA própria mídia (pode ser vazia). */
  original_caption?: string

  media_transcription?: string
  media_url?: string | null
  organization_id?: string
  user_id?: string
  /**
   * Espaços do usuário (2+ memberships ativas), ofertados ao modelo como
   * `w1`/`w2`. Sem sinal na fala, o destino é o espaço pessoal (padrão).
   */
  workspaces?: Array<{ id: string; orgId: string; name: string; type: string; isDefault?: boolean }>
  user_name?: string | null
  raw_payload: unknown
  inbound_message_id?: string | null
  /** Ainda há mídia desta pessoa na fila (rajada continua). */
  burst_more_pending?: boolean
  org_type?: string | null
  is_org_owner?: boolean
  trace_id?: string | null
  cost_mode?: string
  quoted_text?: string | null
  quoted_stanza_id?: string | null
  quoted_from_me?: boolean
  /** Id da mensagem ORIGINAL quando o usuário edita o texto no WhatsApp. */
  edited_message_id?: string | null
  on_ai_failure?: (info: { stage: 'primary' | 'retry' | 'secondary'; error?: string | null; http_status?: number | null }) => void
  /** Limite de mensagens WhatsApp IA do plano; usado para debitar cota no fim do turno. */
  whatsapp_limit?: number
}

export interface UnifiedPipelineOutput {
  trace_id: string
  reply_text: string | null
  /**
   * Move I.46 — Avisos de ação (no máximo 1) que saem em mensagem própria logo
   * após o recibo para nunca ficarem escondidos atrás do "Ler mais".
   */
  separate_notices?: string[]
  passthrough: false
  short_circuit_stage: string
  metadata: Record<string, unknown>
  /** Falha transitória: o worker deve devolver o mesmo job à fila. */
  retryable: boolean
  media: {
    attempted: boolean
    source: 'text' | 'audio' | 'image'
    transcription: null
    fallback_used: false
  }
  pending_clarification_to_persist?: {
    question_asked: string
    awaiting_field: string
    field_hint?: string
    pending_transaction?: Record<string, unknown>
    context_label?: string
    asked_at: string
    attempt: number
  }
  /** Créditos debitados pelo turno (null se não foi possível medir). */
  ai_cost?: {
    credits_used: number
    tokens_in_total: number
    tokens_out_total: number
    usd_total: number
  } | null
}

const HONEST_FAILURE = HONEST_FAILURE_NOTICE

/**
 * Falha de LEITURA (consulta) — nunca de escrita.
 *
 * Dizer "não gravei nada" numa consulta é mentira dupla: não havia o que
 * gravar e o texto joga fora a fala que a IA já escreveu. A voz continua sendo
 * a da Axia (`plan.reply`); o código só acrescenta o fato do que não deu.
 */
function readFailureReply(spoken?: string | null): string {
  const fact = 'Não consegui puxar esses números agora.\n\n_Tenta de novo em instantes que eu busco._'
  const lead = spoken?.trim()
  return lead ? `${lead}\n\n${fact}` : fact
}


/** Lançamento numerado → alvo editável entregue ao modelo. */
function toMediaTarget(entry: NumberedEntry): MediaTarget {
  return {
    index: entry.index,
    description: entry.description,
    amount: entry.amount,
    category: entry.category,
    subcategory: entry.subcategory,
    date: entry.date,
  }
}

/**
 * Cruza os `entry_refs` guardados no artefato da mídia com os lançamentos
 * recentes. É FATO, não interpretação: o modelo passa a ver qual item aquela
 * mídia gerou, em vez de só "já virou lançamento" (trace 6da9dba9).
 */
function resolveMediaTargets(envelope: ContextEnvelope, entryRefs: string[]): MediaTarget[] {
  if (!entryRefs.length) return []
  const wanted = new Set(entryRefs.map(String))
  return envelope.recent_entries
    .filter((e) => wanted.has(String(e.id)) || e.row_ids.some((id) => wanted.has(String(id))))
    .map(toMediaTarget)
}

/**
 * Regra de entrega inegociável: até 10 itens o recibo é inline; a partir de 11
 * o lote vira Magic Link de conferência. Nunca uma lista gigante no WhatsApp.
 */
const MAGIC_LINK_MIN_ITEMS = 11

type RegisteredItem = NonNullable<
  Awaited<ReturnType<typeof commitTurnPlan>>['registered_items']
>[number]

/**
 * Abre a sessão de revisão (`edit_registered`) pros itens JÁ gravados e devolve
 * a mensagem com o link. Falhar aqui nunca derruba o turno — o recibo normal
 * continua valendo.
 */
async function createRegisteredReviewLink(args: {
  supabase: any
  organizationId: string
  userId: string
  phone: string
  source: 'text' | 'audio' | 'image'
  items: RegisteredItem[]
}): Promise<string | null> {
  try {
    const usable = args.items.filter((item) => !!item.persisted_id)
    if (usable.length === 0) return null
    const now = new Date().toISOString()
    const expenses = usable.filter((item) => item.type === 'expense')
    const incomes = usable.filter((item) => item.type === 'income')
    const session = await createWhatsappReviewSession({
      supabase: args.supabase,
      organizationId: args.organizationId,
      userId: args.userId,
      phone: args.phone,
      source: 'batch_draft',
      draft: {
        draft_id: crypto.randomUUID(),
        source: args.source,
        status: 'draft',
        mode: 'edit_registered',
        created_at: now,
        updated_at: now,
        assumptions: { installment_value_mode: 'total' },
        review_reason: 'batch_size',
        items: usable.map((item) => ({
          item_id: crypto.randomUUID(),
          type: item.type,
          amount_total: item.amount_total,
          amount_per_installment: item.amount_per_installment,
          installments: item.installments,
          installment_current: item.installment_current ?? 1,
          entry_mode: (item.installments ?? 1) > 1 ? 'installment' : 'single',
          description: item.description,
          // A observação é parte do lançamento: precisa chegar na tela de
          // conferência, senão o usuário revisa um item sem contexto.
          observation: item.observation ?? null,
          category: item.category,
          subcategory: item.subcategory,
          category_display_name: (item as { category_display_name?: string | null }).category_display_name ?? null,
          subcategory_display_name: (item as { subcategory_display_name?: string | null }).subcategory_display_name ?? null,
          card_name: item.card_name,
          billing_month: item.billing_month,
          due_date: item.due_date,
          purchase_date: item.purchase_date,
          persisted_id: item.persisted_id,
          persisted_table: item.persisted_table,
        })),
        summary: {
          count: usable.length,
          expense_count: expenses.length,
          income_count: incomes.length,
          total_expense_amount: expenses.reduce((sum, i) => sum + Number(i.amount_total || 0), 0),
          total_income_amount: incomes.reduce((sum, i) => sum + Number(i.amount_total || 0), 0),
        },
      },
    })
    return formatWhatsappRegisteredReviewMessage({
      url: session.url,
      expiresAt: session.expiresAt,
      items: usable.map((item) => ({ type: item.type, amount_total: item.amount_total })),
      failed: args.items.length - usable.length,
    })
  } catch (error) {
    console.warn('[unified_magic_link_failed]', String((error as Error)?.message ?? error))
    return null
  }
}

function failFor(source: 'text' | 'audio' | 'image', reason: string): string {
  if (reason === 'invalid_media') {
    return source === 'audio'
      ? '🎙️ Não consegui processar esse áudio. Pode me mandar novamente ou escrever o lançamento?'
      : '📸 Não consegui ler essa imagem. Pode enviar novamente ou escrever o lançamento?'
  }
  return HONEST_FAILURE
}

/**
 * I.25: moeda do perfil vale para todo recibo do turno. Trilha BR (pt-BR) é
 * congelada: só `locale = 'intl'` troca a moeda; qualquer falha = BRL.
 */
export async function runUnifiedPipeline(input: UnifiedPipelineInput): Promise<UnifiedPipelineOutput> {
  let currency = 'BRL'
  try {
    if (input.supabase && input.user_id) {
      const { data } = await input.supabase
        .from('profiles')
        .select('locale, default_currency')
        .eq('user_id', input.user_id)
        .maybeSingle()
      if (data?.locale === 'intl' && /^[A-Z]{3}$/.test(String(data.default_currency ?? ''))) {
        currency = String(data.default_currency)
      }
    }
  } catch { /* sem perfil: BRL */ }
  return withRenderCurrency(currency, () => runUnifiedPipelineInner(input))
}

async function runUnifiedPipelineInner(input: UnifiedPipelineInput): Promise<UnifiedPipelineOutput> {
  const source = input.message_type ?? 'text'
  const trace = newTraceContext({
    phone: input.phone,
    raw_message: input.raw_message,
    organization_id: input.organization_id,
    trace_id: input.trace_id ?? undefined,
  })
  trace.metadata.pipeline = 'unified'
  trace.metadata.build_version = '2026-08-04-unified-v1'
  trace.metadata.message_type = source

  let finalStage = 'unified_failure'
  let finalStatus = 'error'
  let reply = HONEST_FAILURE
  const separateNotices = createSeparateNoticeSlot()
  const builtOutputRef: { current: UnifiedPipelineOutput | null } = { current: null }
  let retryable = false
  /** O artefato citável (`msg:<id>`) desta mensagem já foi gravado neste turno. */
  let citableArtifactWritten = false
  let aiCost: UnifiedPipelineOutput['ai_cost'] = null

  // Memória do turno: preenchida ao longo do caminho e gravada SEMPRE no
  // finally — inclusive quando o turno falha. Foi a ausência disso que fez a
  // transcrição do áudio "esse lançamento é em 5x" sumir sem deixar rastro.
  const memory: {
    transcript: string | null
    modelRaw: unknown
    plan: unknown
    action: string | null
    entryRefs: string[]
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
  } = { transcript: null, modelRaw: null, plan: null, action: null, entryRefs: [], before: null, after: null }

  // Bancada de provas: referência ao envelope real do turno, usada só depois do
  // turno terminar (arquivo do caso). Não influencia decisão nenhuma.
  let capturedEnvelope: ContextEnvelope | null = null


  try {
    if (!input.organization_id || !input.user_id) {
      finalStage = 'identity_missing'
      reply = 'Não encontrei seu vínculo ativo com a Axia. Abra o app e confira seu cadastro antes de tentar novamente.'
      return output()
    }

    if ((source === 'audio' || source === 'image') && !input.media_data_uri) {
      finalStage = 'media_missing'
      reply = failFor(source, 'invalid_media')
      return output()
    }
    if (source === 'audio' && !parseAudioDataUri(input.media_data_uri)) {
      finalStage = 'audio_invalid'
      reply = failFor(source, 'invalid_media')
      return output()
    }

    const gate = await timeStage(trace, 'gate', () => checkAccess(input.supabase, input.organization_id as string))
    if (!gate.allowed) {
      finalStage = `gate_${gate.reason}`
      if (gate.reason === 'no_organization') {
        reply = renderAccessBlock(gate, input.user_name)
        return output()
      }
      const blocked = await resolveBlockedAccessReply({
        supabase: input.supabase, phone: input.phone,
        organizationId: input.organization_id as string,
        rawMessage: input.message_text || input.raw_message,
        userName: input.user_name, gate, traceId: trace.trace_id,
        messageType: source, mediaDataUri: input.media_data_uri,
      })
      reply = blocked.text
      finalStage = `gate_${gate.reason}_${blocked.source}`
      finalStatus = blocked.source === 'canonical' ? 'success' : 'error'
      trace.metadata.blocked_access = { reason: gate.reason, source: blocked.source, error: blocked.error ?? null }
      return output()
    }

    // Move I.49 — Portão de unidades ANTES de qualquer chamada à IA (I.20b).
    // Com `AXIA_POOL_ENFORCEMENT` desligado (default), retorna ok sem ler DB.
    // Quando ligado e esgotado, responde copy fixa via `claimNotice` sem gastar IA.
    const poolGate = await timeStage(
      trace,
      'gate',
      () => checkPoolBeforeAI(input.supabase, input.organization_id as string),
      { substage: 'pool_gate' },
    )
    if (!poolGate.ok) {
      reply = await resolvePoolExhaustedReply(input.supabase, {
        organizationId: input.organization_id as string,
        phone: input.phone,
        gate: poolGate,
        quote: input.message_text || input.raw_message,
        messageType: source,
        receivedAt: trace.started_at,
      })
      finalStage = 'gate_pool_exhausted'
      finalStatus = 'success'
      trace.metadata.pool_exhausted = {
        pool: poolGate.pool,
        used: poolGate.used,
        addon_units: poolGate.addonUnits,
        addon_exhausted_on: poolGate.addonExhaustedOn ?? null,
      }
      return output()
    }

    const envelope = await timeStage(trace, 'route', () => buildContextEnvelope({
      supabase: input.supabase,
      phone: input.phone,
      organization_id: input.organization_id as string,
      workspaces: input.workspaces,
      user_id: input.user_id,
    }), { substage: 'context_envelope' })
    capturedEnvelope = envelope
    // Move I.43 — agenda é de quem escreveu; falha ao carregar só omite o bloco.
    if (input.user_id && input.organization_id) {
      try {
        envelope.agenda = await loadAgendaContext(input.supabase, input.organization_id as string, input.user_id as string)
      } catch (err) {
        console.warn('[agenda_context_failed]', String((err as Error)?.message ?? err))
      }
    }
    /**
     * Move I.43 — executa os pedidos de agenda que a IA decidiu. Só fala
     * "agendei" com linha gravada; "no Google" só com id devolvido pelo Google.
     */
    const runAgenda = async (
      requests: import('../_shared/agenda/agendaWrite.ts').AgendaRequest[],
      opts?: { compact?: boolean },
    ): Promise<string | null> => {
      if (!requests.length || !envelope.agenda || !input.user_id) return null
      const outcomes: AgendaOutcome[] = []
      for (const request of requests) {
        outcomes.push(await applyAgendaRequest({
          supabase: input.supabase,
          orgId: input.organization_id as string,
          userId: input.user_id as string,
          ctx: envelope.agenda,
          request,
        }))
      }
      trace.metadata.wa_agenda = outcomes.map((o) => o.kind === 'done' ? { op: o.op, google: o.google } : { kind: o.kind, reason: (o as { reason?: string }).reason ?? null })
      return renderAgendaBatch(outcomes, opts)
    }

    if (envelope.degraded || Object.keys(envelope.categories).length === 0) {
      finalStage = 'context_degraded'
      return output()
    }

    // Fase 3b — o usuário respondeu citando um recibo meu: informo ao modelo
    // QUAL lançamento ele apontou. Sem correspondência, nada muda.
    if (input.quoted_stanza_id) {
      const quotedTarget = await resolveQuotedTarget({
        supabase: input.supabase,
        phone: input.phone,
        quotedStanzaId: input.quoted_stanza_id,
        quotedFromMe: input.quoted_from_me,
        envelope,
      })
      if (quotedTarget) {
        envelope.quoted_target = {
          index: quotedTarget.index,
          description: quotedTarget.description,
          amount: quotedTarget.amount,
        }
        console.info('[quoted_target_resolved]', JSON.stringify({
          trace_id: trace.trace_id,
          index: quotedTarget.index,
          entry_id: quotedTarget.entry_id,
        }))
      }
    }

    // Um turno humano em duas mensagens: mídia primeiro, complemento depois
    // citando a própria mídia. A leitura já feita volta como contexto E como
    // ancoragem de valor — a mídia nunca é relida (custo zero de IA).
    let companionReading = ''
    let companionTargets: MediaTarget[] = []
    if (input.quoted_stanza_id && source === 'text') {
      const companion = await resolveQuotedMedia({
        supabase: input.supabase,
        phone: input.phone,
        organizationId: input.organization_id as string,
        quotedStanzaId: input.quoted_stanza_id,
      })
      if (companion) {
        companionTargets = resolveMediaTargets(envelope, companion.entry_refs)
        envelope.quoted_media = {
          source: companion.source,
          reading: companion.reading,
          had_entry: companion.had_entry,
          targets: companionTargets,
        }
        companionReading = companion.reading
        trace.metadata.quoted_media = {
          source: companion.source,
          had_entry: companion.had_entry,
          reading_chars: companion.reading.length,
          entry_refs: companion.entry_refs,
          targets: companionTargets.length,
        }
        console.info('[recent_media_injected]', JSON.stringify({
          trace_id: trace.trace_id,
          origem: 'citacao',
          source: companion.source,
          had_entry: companion.had_entry,
          entry_refs: companion.entry_refs.length,
          targets: companionTargets.length,
        }))

      }
    }

    // A citação chegou, mas nada foi encontrado do outro lado: fato perdido
    // entre o WhatsApp e o pipeline. Sem esta sonda a perda era invisível e o
    // turno seguia no fallback por recência (20/08/2026, trace 9bf3c8a7).
    if (input.quoted_stanza_id && !envelope.quoted_media && !envelope.quoted_target) {
      console.warn('[quote_lost_in_transport]', JSON.stringify({
        trace_id: trace.trace_id,
        quoted_stanza_id: input.quoted_stanza_id,
        quoted_from_me: input.quoted_from_me ?? null,
        source,
      }))
    }




    // Sem citação entregue pelo WhatsApp (caso comprovado no trace ea3878b3),
    // a última mídia lida deste telefone entra como PISTA. Custo: uma consulta
    // ao artefato já gravado — a mídia nunca é relida.
    // Citação é identidade soberana, inclusive quando a imagem/áudio citado
    // não gerou lançamento ou não tem leitura financeira. Se o WhatsApp trouxe
    // um reply id, NUNCA preenchemos a lacuna com outra mídia por recência.
    // Foi esse fallback que transferiu "Mochila" da imagem citada para o áudio
    // de R$ 88 (trace 27ae625d).
    if (!input.quoted_stanza_id && !companionReading && source === 'text') {
      const recent = await resolveRecentMedia({
        supabase: input.supabase,
        phone: input.phone,
        organizationId: input.organization_id as string,
        excludeMessageId: input.inbound_message_id ?? null,
      })
      if (recent) {
        companionTargets = resolveMediaTargets(envelope, recent.entry_refs)
        envelope.recent_media = {
          source: recent.source,
          reading: recent.reading,
          had_entry: recent.had_entry,
          minutes_ago: recent.minutes_ago ?? 0,
          targets: companionTargets,
        }
        companionReading = recent.reading
        trace.metadata.recent_media = {
          source: recent.source,
          had_entry: recent.had_entry,
          minutes_ago: recent.minutes_ago ?? 0,
          reading_chars: recent.reading.length,
          entry_refs: recent.entry_refs,
          targets: companionTargets.length,
        }
        console.info('[recent_media_injected]', JSON.stringify({
          trace_id: trace.trace_id,
          origem: 'janela',
          source: recent.source,
          minutes_ago: recent.minutes_ago ?? 0,
          had_entry: recent.had_entry,
          entry_refs: recent.entry_refs.length,
          targets: companionTargets.length,
        }))
      }
    }

    // Edição nativa: o WhatsApp entrega o id da mensagem ORIGINAL. Se aquela
    // mensagem já virou lançamento, o alvo vai marcado ao modelo — a correção
    // é edição, nunca um segundo registro.
    if (input.edited_message_id) {
      const editTargets = envelope.recent_entries
        .filter((e) => e.source_message_id && e.source_message_id === input.edited_message_id)
        .map(toMediaTarget)
      envelope.native_edit = {
        original_message_id: input.edited_message_id,
        targets: editTargets,
      }
      trace.metadata.native_edit = {
        original_message_id: input.edited_message_id,
        targets: editTargets.length,
      }
      console.info('[native_edit_context]', JSON.stringify({
        trace_id: trace.trace_id,
        original_message_id: input.edited_message_id,
        targets: editTargets.length,
      }))
    }






    const lifecycleChoice = lifecycleChoiceByNumber(envelope.pending_menu, input.message_text || input.raw_message || '')
    if (lifecycleChoice && envelope.pending_menu) {
      const answer = await consumeLifecycleMenu(input.supabase, input.phone, input.organization_id as string,
        envelope.pending_menu.created_at, lifecycleChoice)
      if (answer) {
        finalStatus = 'success'
        finalStage = 'menu_lifecycle_app_path_numeric'
        reply = answer
        return output()
      }
    }

    // Menu de cartão numerado: "4" é INDEXAÇÃO, não interpretação.
    // Incidente 05/08/2026: o usuário respondeu 4 (Sicoob Mayra) e o modelo
    // devolveu o option_id da opção 5 (Sicredi) — dinheiro na fatura errada.
    // Quando o próprio sistema numerou o menu, quem resolve o número é o
    // código; qualquer outra forma de resposta segue NLP-first.
    if (envelope.pending_menu?.source === 'card_choice') {
      const slot = await loadCardChoiceSlot(input.supabase, input.phone)
      const picked = slot
        ? resolveCardChoiceByNumber(slot, input.message_text || input.raw_message || '')
        : null
      if (picked) {
        const applied = await applyCardChoice({
          supabase: input.supabase,
          organizationId: input.organization_id as string,
          phone: input.phone,
          optionId: picked.option_id,
        })
        finalStatus = 'success'
        console.info('[card_choice_numeric]', JSON.stringify({
          trace_id: trace.trace_id,
          index: picked.index ?? null,
          option_id: picked.option_id,
          ok: applied.ok,
        }))
        if (!applied.ok) {
          finalStage = `menu_card_choice_${applied.reason}`
          reply = applied.reason === 'expired'
            ? 'Essa pergunta do cartão já expirou aqui do meu lado. Se quiser, me diz "muda o cartão do <lançamento> pro <cartão>" que eu ajusto. 🙂'
            : applied.reason === 'invoice_paid'
            ? '💳 Não liguei o cartão porque a fatura de destino já consta como paga. Você pode conferir e ajustar pelo app. 🧡'
            : applied.reason === 'target_gone'
            ? 'Esse lançamento não está mais aqui — parece que foi apagado depois que eu perguntei. Se quiser registrar de novo, é só me mandar. 🙂'
            : 'Não consegui vincular esse cartão agora. Me diz o nome do cartão que eu tento de novo. 🙂'
          return output()
        }
        if (applied.outcome === 'declined') {
          finalStage = 'menu_card_choice_declined'
          reply = '👍 Beleza, deixei sem cartão. Se depois quiser vincular, é só me dizer qual é.'
          return output()
        }
        finalStage = 'menu_card_choice_linked_numeric'
        const alvoNum = applied.description ? `*${applied.description}*` : 'o lançamento'
        const parcelasNum = applied.entries <= 1 && applied.rows > 1 ? ` (${applied.rows} parcelas)` : ''
        reply = applied.entries > 1
          ? `💳 Pronto — os ${applied.entries} lançamentos${applied.rows > applied.entries ? ` (${applied.rows} parcelas no total)` : ''} agora estão no *${applied.card_name}*, cada um na fatura certa.`
          : `💳 Pronto — ${alvoNum}${parcelasNum} agora está no *${applied.card_name}*, na fatura certa.`
        return output()
      }
    }



    // I.62 — "fatura ou compra parcelada?": a escolha leva a lista já lida ao
    // commit. Número = índice (código); palavras = IA via plan.menu.
    const commitInvoiceChoice = async (optionId: string): Promise<void> => {
      const taken = await takeInvoiceChoice(input.supabase, input.phone, input.organization_id as string, optionId)
      finalStatus = 'success'
      if (!taken.ok) {
        finalStage = `menu_invoice_choice_${taken.reason}`
        reply = 'Essa pergunta já expirou do meu lado. Me manda as fotos de novo dizendo se é fatura do cartão ou compra parcelada que eu anoto. 🙂'
        return
      }
      // Um lote (foto) por vez: a deduplicação de fatura enxerga o lote anterior
      // (prints sobrepostos viram 1 linha) e nenhuma transação fica gigante.
      const refs: string[] = []
      const replies: string[] = []
      const pending: number[] = []
      for (const batch of taken.plans) {
        const committed = await timeStage(trace, 'execute', () => commitTurnPlan({
          plan: batch.plan,
          envelope,
          input: {
            supabase: input.supabase,
            organization_id: input.organization_id as string,
            user_id: input.user_id as string,
            phone: input.phone,
            raw_message: input.raw_message,
            inbound_message_id: input.inbound_message_id,
            media_inputs: null,
            media_type: source,
            media_url: null,
            organization_type: input.org_type,
            has_multiple_spaces: (input.workspaces?.length ?? 0) > 1,
            workspaces: input.workspaces,
            is_org_owner: input.is_org_owner,
          },
        }), { substage: 'invoice_choice_commit' }).catch((e) => ({ ok: false, error: String(e) } as any))
        console.info('[invoice_choice_applied]', JSON.stringify({
          trace_id: trace.trace_id, kind: taken.kind, batch: batch.index, lines: batch.plan.operations.length, ok: committed.ok,
        }))
        if (!committed.ok) { pending.push(batch.index); continue }
        trace.metadata.committer = committed
        refs.push(...[
          ...(Array.isArray((committed as any).ledger_ids) ? (committed as any).ledger_ids : []),
          ...(Array.isArray((committed as any).affected_ids) ? (committed as any).affected_ids : []),
        ].filter(Boolean).map(String))
        if (committed.reply) replies.push(String(committed.reply))
      }
      // A pergunta só sai do estado depois de gravar; lote que falhou continua nela.
      await settleInvoiceChoice(input.supabase, input.phone, input.organization_id as string, pending)
      memory.entryRefs = refs
      if (pending.length && !replies.length) {
        finalStage = 'invoice_choice_commit_failed'
        finalStatus = 'error'
        reply = 'Não consegui terminar de anotar agora. Guardei as compras: responde *1* ou *2* de novo que eu tento outra vez.'
        return
      }
      finalStage = `menu_invoice_choice_${taken.kind}`
      if (taken.plans.length === 1) reply = replies[0]
      else {
        const facts = await computeBurstFacts(input.supabase, refs, taken.plans.length, pending.length, input.organization_id as string)
        reply = renderBurstSummary(facts, input.user_name || null)
      }
      if (pending.length) reply += '\n\nUma parte não consegui anotar agora. Responde *1* ou *2* de novo que eu termino.'
    }
    if (envelope.pending_menu?.source === 'invoice_choice') {
      const optionId = invoiceChoiceByNumber(input.message_text || input.raw_message || '')
      if (optionId) {
        await commitInvoiceChoice(optionId)
        return output()
      }
    }

    // Mesma regra do menu de cartão: número respondido a menu numerado é
    // ÍNDICE, resolvido por código. Aqui é o desempate de categoria que o
    // próprio modelo declarou.
    if (envelope.pending_menu?.source === 'subcategory_choice') {
      const slot = await loadSubcategoryChoiceSlot(input.supabase, input.phone)
      const picked = slot
        ? resolveSubcategoryChoiceByNumber(slot, input.message_text || input.raw_message || '')
        : null
      if (picked) {
        const applied = await applySubcategoryChoice({
          supabase: input.supabase,
          organizationId: input.organization_id as string,
          phone: input.phone,
          optionId: picked.option_id,
        })
        finalStatus = 'success'
        console.info('[subcategory_choice_numeric]', JSON.stringify({
          trace_id: trace.trace_id,
          index: picked.index,
          ok: applied.ok,
        }))
        if (!applied.ok) {
          finalStage = `menu_subcategory_choice_${applied.reason}`
          reply = applied.reason === 'expired'
            ? 'Essa pergunta de categoria já expirou aqui. Se quiser, me diz "muda a categoria do <lançamento> pra <categoria>" que eu ajusto. 🙂'
            : 'Não consegui ajustar a categoria agora. Me diz o nome dela que eu tento de novo. 🙂'
          return output()
        }
        if (applied.outcome === 'kept') {
          finalStage = 'menu_subcategory_choice_kept'
          reply = '👍 Deixei como estava. Se mudar de ideia, é só me dizer a categoria.'
          return output()
        }
        finalStage = 'menu_subcategory_choice_applied'
        const alvoSub = applied.description ? `*${applied.description}*` : 'o lançamento'
        reply = `🏷️ Pronto — ${alvoSub} agora está em *${applied.category} › ${applied.subcategory}*.`
        return output()
      }
    }

    // Escolha do espaço: pendente x já baixado. Número é ÍNDICE — a decisão
    // fica gravada com autor e canal, então a pergunta não volta.
    if (envelope.pending_menu?.source === 'status_decision') {
      const slot = await loadStatusDecisionSlot(input.supabase, input.phone)
      const picked = slot
        ? resolveStatusDecisionByNumber(slot, input.message_text || input.raw_message || '')
        : null
      if (picked) {
        const applied = await applyStatusDecision({
          supabase: input.supabase,
          phone: input.phone,
          organizationId: input.organization_id as string,
          userId: input.user_id ?? null,
          optionId: picked.option_id,
        })
        finalStatus = 'success'
        console.info('[status_decision_numeric]', JSON.stringify({
          trace_id: trace.trace_id,
          index: picked.index,
          ok: applied.ok,
        }))
        if (!applied.ok) {
          finalStage = `menu_status_decision_${applied.reason}`
          reply = statusDecisionFailureNotice(applied.reason)
          return output()
        }
        finalStage = 'menu_status_decision_saved'
        reply = statusDecisionSavedNotice(applied.value)
        return output()
      }
    }

    // Move I.42: possível repetição. Número é ÍNDICE resolvido por código.
    if (envelope.pending_menu?.source === 'possible_duplicate') {
      const slot = await loadDuplicateSlot(input.supabase, input.phone)
      const picked = slot ? resolveDuplicateByNumber(slot, input.message_text || input.raw_message || '') : null
      if (picked) {
        const applied = await applyDuplicateChoice({
          supabase: input.supabase, phone: input.phone,
          organizationId: input.organization_id as string, userId: input.user_id ?? null, optionId: picked.option_id,
        })
        finalStatus = 'success'
        finalStage = applied.ok ? `menu_duplicate_${applied.outcome}` : `menu_duplicate_${applied.reason}`
        reply = duplicateAppliedNotice(applied)
        return output()
      }
    }



    // Resposta ao menu "onde eu coloco isso?" (o usuário é quem decide o
    // destino). O número é ÍNDICE resolvido por código; a escolha volta pro
    // pipeline como frase natural, para rodar na mesma máquina de edição.
    //
    // Quando ele escolhe classificação, guardamos o TERMO pedido: se o
    // catálogo da organização não tiver aquilo, o recibo diz a verdade e
    // oferece criar a categoria — nunca finge que atendeu ao pé da letra.
    let classificationRequestTerm: string | null = null
    // Destino JÁ escolhido neste turno. Se o pipeline voltar a montar a mesma
    // pergunta, é laço — e laço morre no dedup de 90s virando silêncio
    // (12/08/2026, trace 0211ad23). Guardamos a escolha para responder a
    // verdade em vez de repetir a pergunta.
    let answeredEditField: { term: string; optionId: string; targetDescription: string | null } | null = null
    // Termo vivo da pergunta em aberto ("oficina"). Quando o usuário responde
    // pelo NOME da opção ("subcategoria"), a citação do modelo é a palavra do
    // menu — o termo pedido continua sendo este (12/08/2026, trace b313a34b).
    let pendingEditField: { term: string; targetDescription: string | null } | null = null
    {
      const editSlot = await loadEditFieldSlot(input.supabase, input.phone)
      if (editSlot) {
        pendingEditField = {
          term: editSlot.term,
          targetDescription: editSlot.target.description ?? null,
        }
      }
      // Mesma guarda do menu de cartão: o número só é ÍNDICE desta pergunta se
      // for ela a pergunta viva. Sem isso, dois menus disputavam o mesmo "1".
      const editIsLiveMenu = envelope.pending_menu?.source === 'edit_field_choice'
      const pickedField = (editSlot && editIsLiveMenu)
        ? resolveEditFieldByNumber(editSlot, input.message_text || input.raw_message || '')
        : null

      if (editSlot && pickedField) {
        await clearEditFieldSlot(input.supabase, input.phone, input.organization_id as string)
        // A pergunta acabou de ser respondida: ela não pode continuar viva no
        // envelope, senão o modelo responde "menu" a um menu que não existe mais.
        envelope.pending_menu = null
        console.info('[edit_field_choice_numeric]', JSON.stringify({
          trace_id: trace.trace_id,
          index: pickedField.index,
          option_id: pickedField.option_id,
          term: editSlot.term,
        }))
        if (!pickedField.rewrite) {
          finalStatus = 'success'
          finalStage = 'menu_edit_field_declined'
          reply = '👍 Fechado, deixei do jeito que estava. Qualquer coisa é só me chamar.'
          return output()
        }
        if (pickedField.option_id === 'edit_field:category') {
          classificationRequestTerm = editSlot.term
        }
        answeredEditField = {
          term: editSlot.term,
          optionId: pickedField.option_id,
          targetDescription: editSlot.target.description ?? null,
        }
        input.message_text = pickedField.rewrite
        envelope.quoted_target = {
          index: editSlot.target.index,
          description: editSlot.target.description ?? '',
          amount: Number(editSlot.target.amount ?? 0),
        }
      }
    }



    const resolved = await timeStage(trace, 'intent', () => resolveTurn({
      envelope,
      rawMessage: input.message_text || input.raw_message,
      messageType: source,
      mediaDataUri: input.media_data_uri ?? null,
      mediaDataUris: input.media_data_uris?.length ? input.media_data_uris : null,
      mediaInputs: input.media_inputs?.length ? input.media_inputs : null,
      separateTexts: input.separate_texts?.length ? input.separate_texts : null,
      originalCaption: input.original_caption ?? null,

      userName: input.user_name,
      supabase: input.supabase,
      phone: input.phone,
      trace_id: trace.trace_id,
      // Leitura da mídia companheira (citada ou da janela recente) = prova
      // literal do valor no MESMO turno humano. Campo separado de
      // `priorReadings`, que é trecho de áudio longo e nunca ancora dinheiro.
      companionReading: companionReading || undefined,

    }), { substage: 'turn_resolver' })
    trace.metadata.resolver = {
      ok: resolved.ok,
      error: resolved.error ?? null,
      action: resolved.plan?.action ?? null,
      content_kind: resolved.plan?.content_kind ?? null,
      items: resolved.plan?.operations.length ?? 0,
      latency_ms: resolved.latency_ms,
      tokens_in: resolved.tokens_in ?? null,
      tokens_out: resolved.tokens_out ?? null,
      truncated: resolved.truncated ?? false,
      finish_reason: resolved.finish_reason ?? null,
      response_source: resolved.response_source ?? null,
      validation_errors: resolved.validation_errors ?? [],
      // Diagnóstico explicável: quando a IA não devolve plano utilizável,
      // guardamos um recorte do que ela realmente respondeu.
      raw_preview: resolved.ok
        ? null
        : String(resolved.raw_tool_arguments ?? resolved.recognized_text ?? '').slice(0, 4000) || null,
    }
    // I.12d: valor DITO que ficou só no trecho descartado do título é prova
    // observável (Regra 9) — nunca muda a decisão, só aparece na auditoria.
    try {
      const dropped = ((resolved.plan?.operations ?? []) as any[])
        .filter((o) => {
          const d = String(o?.description_dropped ?? '').trim()
          const q = String(o?.amount_quote ?? '').trim()
          return d && quoteLooksLikeMoney(d) && !(q && d.includes(q))
        })
        .map((o) => String(o.description_dropped).trim())
      if (dropped.length) {
        trace.metadata.spoken_amount_dropped = dropped.slice(0, 5)
        console.warn('[spoken_amount_dropped]', JSON.stringify({ trace_id: trace.trace_id, dropped: dropped.slice(0, 5) }))
      }
    } catch { /* observação nunca derruba turno */ }

    // O que a IA leu e planejou entra na memória ANTES de qualquer veredito:
    // turno que falha é justamente o que mais precisa ser auditável.
    memory.transcript = resolved.transcript ?? resolved.recognized_text ?? null
    memory.modelRaw = resolved.raw_tool_arguments ?? null
    memory.plan = resolved.plan ?? null
    // Rastro durável de TODO turno (texto, áudio, imagem; sucesso e falha): o
    // que a IA devolveu e o que a conferência descartou, com o motivo. Antes
    // isso vivia só em log passageiro.
    try {
      const rawForTrace = typeof memory.modelRaw === 'string' ? memory.modelRaw : JSON.stringify(memory.modelRaw ?? '')
      if (rawForTrace && rawForTrace !== '""') trace.metadata.model_raw = rawForTrace.slice(0, 6000)
      const discards = (resolved.plan as { discards?: unknown[] } | null)?.discards
      if (Array.isArray(discards) && discards.length) trace.metadata.discards = discards.slice(0, 10)
      if ((resolved.plan as { source_reading_synthesized?: boolean } | null)?.source_reading_synthesized) {
        trace.metadata.source_reading_missing = true
      }
    } catch { /* auditoria nunca derruba turno */ }
    memory.action = resolved.plan?.action ?? null

    /**
     * Pedido app-only / fora de escopo vira acolhimento. Função única usada
     * tanto no plano com itens quanto no plano SEM itens (10/08/2026: o ramo
     * `no_items` retornava antes e engolia o redirect de escopo).
     */
    const resolveAppOnlyReply = async (
      requests: Array<{ capability: string; target?: number; requested_value?: string | null }>,
      aiReply?: string | null,
    ): Promise<string | null> => {
      if (!requests.length) return null
      // Move I.52: pedido de exclusão de conta e/ou pausa de mensagens — a voz
      // nasce na IA (`aiReply`) e o sistema anexa os links factuais de todas as saídas.
      const exitCapabilities = requests
        .map((candidate) => candidate.capability)
        .filter((cap): cap is AccountExitCapability => isAccountExitCapability(cap))
      if (exitCapabilities.length > 0) {
        return renderAccountExitReply({ capabilities: exitCapabilities, aiReply })
      }
      const paymentMethodNotTracked = requests.some((request) =>
        request.capability === 'payment_method_not_tracked')
      const request = requests.find((candidate) =>
        candidate.capability === 'mark_as_paid' || candidate.capability === 'mark_as_received')
        ?? requests.find((candidate) => candidate.capability === 'change_due_or_payment_date')
        ?? requests.find((candidate) => candidate.capability === 'status_ack')
        ?? requests[0]
      const target = envelope.recent_entries.find((entry) => entry.index === request.target)
        ?? envelope.last_entry

      // Move I.36: baixa e reversão são executadas aqui — a IA decidiu a
      // direção com citação literal; o código só aplica e conta o fato.
      const runSettle = async (
        capability: SettleCapability,
        req: { target?: number; requested_value?: string | null } = request,
      ): Promise<{ text: string | null; failed: boolean; outcome: SettleOutcome }> => {
        const byIndex = envelope.recent_entries.find((entry) => entry.index === req.target)
        const settleTarget = (envelope.quoted_target && envelope.quoted_target.index === req.target
          ? envelope.quoted_target
          : byIndex ?? (req === request ? target : null)) as never
        const outcome = await settleEntry({
          supabase: input.supabase,
          target: settleTarget,
          capability,
          fallbackOrgId: input.organization_id as string,
          today: todayBRT(),
          requestedDate: req.requested_value ?? null,
        })
        console.info('[wa_settle]', JSON.stringify({ trace_id: trace.trace_id, capability, target: req.target ?? null, outcome: outcome.kind, reason: (outcome as { reason?: string }).reason ?? null }))
        return { text: outcome.kind === 'failed' ? null : renderSettleReply(outcome, URLS.cards), failed: outcome.kind === 'failed', outcome }
      }
      const settleRequests = requests.filter((candidate) => SETTLE_CAPABILITIES.has(candidate.capability))
      if (settleRequests.length) {
        const seen = new Set<number>()
        const lines: string[] = []
        const outcomes: SettleOutcome[] = []
        let failures = 0
        for (const req of settleRequests) {
          if (req.target != null && seen.has(req.target)) continue
          if (req.target != null) seen.add(req.target)
          const r = await runSettle(req.capability as SettleCapability, req)
          if (r.failed) failures++
          if (r.text) lines.push(r.text)
          outcomes.push(r.outcome)
        }
        trace.metadata.wa_settle = { requested: settleRequests.length, replied: lines.length, failures }
        if (failures && !lines.length) return HONEST_FAILURE
        if (lines.length) {
          const batch = renderSettleBatch(outcomes, URLS.cards)
          if (batch) { lines.length = 0; lines.push(batch) }
          if (failures) lines.push('Alguma não consegui atualizar agora — confere no app que eu não quero te dar informação errada.')
          return lines.join('\n\n')
        }
      }
      // Meio de pagamento não é tela nem campo: é fronteira de escopo. A Axia
      // acolhe e explica o que ela mapeia hoje — sem magic link de baixa.
      if (request.capability === 'payment_method_not_tracked') {
        return renderAppRedirect('payment_method_not_tracked')
      }

      // Fatura de cartão inteira: não vira lançamento avulso no WhatsApp. O
      // importador do app revisa linha a linha antes de salvar.
      if (request.capability === 'import_card_invoice') {
        return renderAppRedirect('import_card_invoice')
      }

      // Sonho e orçamento ainda não existem: não há alvo, nem baixa, nem magic
      // link de lançamento — só o convite pra criar no app.
      if (request.capability === 'create_goal' || request.capability === 'create_budget') {
        return renderAppRedirect(request.capability)
      }

      const direction: 'expense' | 'income' = target?.direction === 'income' ? 'income' : 'expense'

      // Confirmação ("paguei em dinheiro à vista"), não pedido de baixa. Se a
      // org já grava como pago, nada a fazer: reconhece e encerra. Se grava
      // como pendente, o usuário precisa mesmo do link — vira cenário de baixa.
      if (request.capability === 'status_ack') {
        const statusDefault = await getWaStatusDefault(
          input.supabase,
          input.organization_id as string,
          direction,
        )
        if (statusDefault === 'pago') {
          return renderStatusAck({
            direction,
            targetDescription: target?.description,
            paymentMethodMentioned: paymentMethodNotTracked,
          })
        }
      }
      // Confirmação de pagamento sobre conta ainda aberta = baixa de fato.
      if (request.capability === 'status_ack') {
        const settled = await runSettle(direction === 'income' ? 'mark_as_received' : 'mark_as_paid')
        if (settled.failed) return HONEST_FAILURE
        if (settled.text) return settled.text
      }

      const capability = (request.capability === 'mark_as_paid' || request.capability === 'status_ack' || request.capability === 'mark_as_pending')
          && direction === 'income'
        ? 'mark_as_received'
        : request.capability === 'status_ack' || request.capability === 'mark_as_pending'
        ? 'mark_as_paid'
        : request.capability

      return renderTurnAppOnlyRedirect({
        capability: capability as never,
        targetDescription: target?.description,
        requestedValue: request.requested_value ?? undefined,
        supabase: input.supabase,
        organizationId: input.organization_id as string,
        userId: input.user_id as string,
        phone: input.phone,
        persistedId: target?.id ?? null,
        persistedTable: direction === 'income' ? 'contas_receber' : 'contas_pagar',
        registeredDraftItem: null,
        paymentMethodNotTracked,
      })
    }


    let safety = planIsSafeToExecute(resolved.plan, { truncated: resolved.truncated })

    // Plano vazio COM alvo apontado não é "fora de escopo": é edição em que o
    // modelo não sabe QUAL campo mudar (11/08/2026, trace d8a661ab — "Coloca
    // aqui como gastos para oficina" citando o recibo). Antes isso disparava
    // outra chamada de modelo (`editRecovery`, removido em 12/08/2026); agora o
    // próprio contrato exige `edit_term` nessa situação e o código só pergunta.
    if (resolved.ok && resolved.plan && !safety.safe && safety.reason === 'no_items') {
      const alvoEdicao = envelope.quoted_target ?? companionTargets[0] ?? null
      const termo = String(resolved.plan.edit_term ?? '').trim()
      console.info('[plan_zero_items_edit_term]', JSON.stringify({
        trace_id: trace.trace_id,
        target_index: alvoEdicao?.index ?? null,
        has_term: !!termo,
      }))
      if (answeredEditField) {
        console.warn('[edit_field_question_loop_blocked]', JSON.stringify({
          trace_id: trace.trace_id,
          from: 'plan_zero_items',
          option_id: answeredEditField.optionId,
          term: answeredEditField.term,
        }))
        finalStatus = 'success'
        finalStage = 'edit_field_unresolved'
        reply = buildEditFieldUnresolvedReply(answeredEditField)
        return output()
      }
      if (alvoEdicao && termo) {
        const { text, slot } = buildEditFieldQuestion({
          term: termo,
          target: {
            index: alvoEdicao.index,
            description: alvoEdicao.description ?? null,
            amount: alvoEdicao.amount ?? null,
            direction: (alvoEdicao as { direction?: string | null }).direction ?? null,
          },
        })
        try {
          await persistEditFieldQuestion(
            input.supabase,
            input.phone,
            input.organization_id as string,
            slot,
          )
        } catch (e) {
          console.warn('[edit_field_question_persist_failed]', (e as Error).message)
        }
        finalStatus = 'success'
        finalStage = 'edit_field_question'
        reply = text
        return output()
      }
    }


    if (!resolved.ok || !resolved.plan || !safety.safe) {

      finalStage = `resolver_${resolved.error ?? safety.reason ?? 'unsafe'}`
      // `coverage_incomplete` é TERMINAL: reprocessar o mesmo áudio só gerava
      // resposta duplicada e custo dobrado. Falta de item vira aviso, não retry.
      retryable = resolved.error?.startsWith('gateway_error:') === true
        || resolved.error === 'timeout'
        || resolved.error === 'no_tool_call'


      reply = resolved.plan?.question?.trim() || HONEST_FAILURE

      // Plano válido, zero itens: a IA entendeu o pedido mas não achou valor
      // ancorado. Isso NÃO é falha de sistema — é pedido sem valor. Resposta
      // específica, sem reenfileiramento (trace ea3878b3: o job falhou e foi
      // reprocessado 87s depois só para ser descartado por idempotência).
      if (resolved.ok && resolved.plan && safety.reason === 'no_items') {
        finalStatus = 'success'
        const alvo = envelope.last_entry?.description?.trim()
        const alvoVinculado = companionTargets[0] ?? null
        console.info('[plan_zero_items]', JSON.stringify({
          trace_id: trace.trace_id,
          action: resolved.plan.action,
          had_recent_media: !!(envelope.quoted_media || envelope.recent_media),
          linked_targets: companionTargets.length,
          has_last_entry: !!alvo,
        }))
        // A IA pediu algo que o app resolve (data/baixa) ou que está fora do
        // escopo (meio de pagamento, conta, transferência): acolhe e direciona
        // em vez de cobrar um valor que ninguém ia dizer.
        const zeroItemAppOnly = await resolveAppOnlyReply(
          (resolved.plan.app_only_requests ?? []) as never,
          resolved.plan.reply,
        )
        if (zeroItemAppOnly) {
          finalStage = 'app_only_redirect'
          reply = zeroItemAppOnly
          console.info('[turn_app_only_redirect]', JSON.stringify({
            trace_id: trace.trace_id,
            from: 'plan_zero_items',
            capabilities: (resolved.plan.app_only_requests ?? []).map((r) => r.capability),
          }))
          return output()
        }

        // Quem fala é a Axia: a fala final vem SEMPRE do plano. O código não
        // escolhe frase de comprovante, de escopo ou de "faltou o valor"
        // (19/08/2026, trace e8d3a564: áudio "cem reais de diesel" respondido
        // com copy de comprovante). Plano sem operação e sem fala é falha de
        // contrato — explícita, observável, nunca conversa inventada.
        const falaDoPlano = resolved.plan.question?.trim() || resolved.plan.reply?.trim() || ''
        if (falaDoPlano) {
          if (resolved.plan.question?.trim() || resolved.plan.action === 'perguntar') {
            memory.action = 'perguntar'
            finalStage = 'clarification'
          }
          reply = falaDoPlano
          return output()
        }

        // O item existiu e foi descartado por falta de âncora de valor. Isso
        // NÃO é problema de transporte — mentir sobre a causa fez o usuário
        // repetir o áudio (03/09/2026, trace 757bc532). Aqui a Axia diz o que
        // ouviu e pergunta o que faltou provar.
        // Move I.54: item que a IA mandou SEM valor também é fato sem valor
        // (antes só o descarte por âncora contava, e texto nunca tinha
        // `source_reading` — "Recebi o salário hoje" virava falha genérica).
        const droppedByAnchor = Number(resolved.plan.dropped_not_anchored ?? 0) > 0
          || Number(resolved.plan.dropped_no_amount ?? 0) > 0
        const isTextTurn = input.message_type === 'text'
        const isSentinel = (v: string) => /^\((?:áudio|audio|imagem|documento|vídeo|video)[^)]*\)$/i.test(v.trim())
        const rawLiteral = String(input.message_text || input.raw_message || "").trim()
        const leitura = (resolved.plan.source_reading ?? '')
          .replace(/^\s*\[\d+\]\s*/, '')
          .trim() || (isTextTurn && rawLiteral && !isSentinel(rawLiteral) ? rawLiteral : '')
        if (droppedByAnchor && leitura) {
          finalStage = 'plan_amount_unanchored'
          memory.action = 'perguntar'
          memory.transcript = memory.transcript || leitura
          console.warn('[plan_amount_unanchored]', JSON.stringify({
            trace_id: trace.trace_id,
            dropped: resolved.plan.dropped_not_anchored,
            message_type: input.message_type,
          }))
          reply = amountUnanchoredNotice(leitura, isTextTurn && !resolved.plan.source_reading ? 'text' : 'audio')
          return output()
        }

        finalStage = 'contract_empty_plan'
        console.error('[contract_empty_plan]', JSON.stringify({
          trace_id: trace.trace_id,
          action: resolved.plan.action,
          content_kind: resolved.plan.content_kind,
          message_type: input.message_type,
          finish_reason: resolved.finish_reason ?? null,
          linked_target: alvoVinculado?.index ?? null,
          has_last_entry: !!alvo,
        }))
        reply = HONEST_FAILURE

      }
      return output()
    }


    const plan = resolved.plan
    const authorization = authorizeTurnPlan(plan, envelope, {
      rawMessage: input.message_text || input.raw_message,
      reading: resolved.transcript ?? null,
    })
    trace.metadata.turn_authorization = {
      app_only_requests: authorization.appOnlyRequests.map((request) => request.capability),
      stripped_fields: authorization.strippedFields,
      has_mutation: !!authorization.mutationPlan,
      unknown_fields: authorization.unknownFields,
      unresolved_fields: authorization.unresolvedFields,
      decision_diff: authorization.decisionDiff,
    }

    const appOnlyReply = await resolveAppOnlyReply(authorization.appOnlyRequests as never, plan.reply)

    // Trava factual (zero lista de palavras): mensagem sem citação que repete
    // exatamente o valor de um lançamento recente nunca troca direção/título em
    // silêncio ("505 Mamão" após "Recebido 505", "Recebido 225" após "225 aipim",
    // "Recebido 110" 49 min após "Pix enviado 110").
    const rawMsgForGuard = String(input.message_text || input.raw_message || '').trim()
    const openQForSameAmount = findOpenQuestion(envelope)
    const answeringSameAmountClarification = openQForSameAmount?.stop_reason === 'same_amount_edit_clarification'
    const ambiguousSameAmountTarget = !answeredEditField && !answeringSameAmountClarification
      ? detectAmbiguousSameAmountEdit(plan, authorization.mutationPlan, envelope, rawMsgForGuard)
      : null
    if (ambiguousSameAmountTarget) {
      console.warn('[same_amount_edit_clarification]', JSON.stringify({
        trace_id: trace.trace_id,
        target_id: ambiguousSameAmountTarget.id,
        target_amount: ambiguousSameAmountTarget.amount,
        target_direction: ambiguousSameAmountTarget.direction,
        fields: Object.keys(authorization.mutationPlan?.fields ?? {}),
      }))
      memory.action = 'perguntar'
      finalStatus = 'success'
      finalStage = 'same_amount_edit_clarification'
      reply = sameAmountEditClarificationNotice({
        rawText: rawMsgForGuard,
        targetDescription: ambiguousSameAmountTarget.description,
        targetAmount: ambiguousSameAmountTarget.amount,
        targetDirection: ambiguousSameAmountTarget.direction,
      })
      return output()
    }

    // Edição declarada SEM campo, com termo interpretado: a IA entendeu o
    // sentido e devolve a decisão do destino a quem é dono dela — o usuário.
    if (plan.action === 'editar' && !authorization.mutationPlan && String(plan.edit_term ?? '').trim()) {
      const alvoTermo = envelope.quoted_target
        ?? envelope.recent_entries.find((entry) => entry.index === (plan.targets[0] ?? 1))
        ?? companionTargets[0]
        ?? null
      // Já perguntamos e ele já respondeu: repetir a pergunta é o laço que
      // termina em silêncio. Aqui só cabe a verdade.
      if (answeredEditField) {
        console.warn('[edit_field_question_loop_blocked]', JSON.stringify({
          trace_id: trace.trace_id,
          from: 'edit_no_field',
          option_id: answeredEditField.optionId,
          term: answeredEditField.term,
        }))
        finalStatus = 'success'
        finalStage = 'edit_field_unresolved'
        reply = buildEditFieldUnresolvedReply(answeredEditField)
        return output()
      }
      if (alvoTermo) {
        const { text, slot } = buildEditFieldQuestion({
          term: String(plan.edit_term).trim(),
          target: {
            index: alvoTermo.index,
            description: alvoTermo.description ?? null,
            amount: alvoTermo.amount ?? null,
            direction: (alvoTermo as { direction?: string | null }).direction ?? null,
          },
        })
        try {
          await persistEditFieldQuestion(input.supabase, input.phone, input.organization_id as string, slot)
        } catch (e) {
          console.warn('[edit_field_question_persist_failed]', (e as Error).message)
        }
        finalStatus = 'success'
        finalStage = 'edit_field_question'
        reply = text
        return output()
      }
    }

    // Campo interno rejeitado é FALHA NOSSA de contrato, nunca dúvida do

    // usuário: transformar isso em menu já expôs identificador de catálogo
    // ("s145") como se fosse palavra dele (12/08/2026, trace 580b2404).
    // A pergunta legítima nasce de `edit_term` declarado pela IA; aqui só cabe
    // honestidade — nada gravado, nada de menu, nada de código interno.
    if (plan.action === 'editar' && !authorization.mutationPlan && authorization.unresolvedFields.length) {
      console.warn('[edit_contract_unresolved]', JSON.stringify({
        trace_id: trace.trace_id,
        fields: authorization.unresolvedFields,
      }))
      finalStatus = 'success'
      finalStage = 'edit_contract_unresolved'
      reply = 'Não consegui aplicar essa alteração agora e não gravei nada. 😕 Me manda de novo em instantes?'
      return output()
    }



    // Move I.56: abatimento sem prova nesta mensagem não grava e não vira
    // "não mudei nada" com texto de baixa/data.
    if (plan.action === 'editar' && !authorization.mutationPlan && !appOnlyReply
      && authorization.decisionDiff.some((d) => d.reason === 'quote_not_in_source')) {
      finalStage = 'edit_card_credit_unproven'
      finalStatus = 'success'
      reply = cardCreditUnprovenNotice()
      return output()
    }

    if (plan.action === 'editar' && !authorization.mutationPlan && appOnlyReply) {
      finalStage = 'app_only_redirect'
      finalStatus = 'success'
      reply = appOnlyReply
      console.info('[turn_app_only_redirect]', JSON.stringify({
        trace_id: trace.trace_id,
        capabilities: authorization.appOnlyRequests.map((request) => request.capability),
        stripped_fields: authorization.strippedFields,
      }))
      return output()
    }

    // Menu em aberto: a IA já interpretou o sentido da resposta ("2", "a
    // segunda", "registra mesmo assim"). Aqui só executamos o option_id.
    if (plan.action === 'menu') {
      const optionId = plan.menu_choice?.option_id ?? ''
      const lifecycleReply = lifecycleMenuReply(optionId)
      if (lifecycleReply && envelope.pending_menu?.source.startsWith('lifecycle_')
        && envelope.pending_menu.options.some((o) => o.option_id === optionId)) {
        const answer = await consumeLifecycleMenu(input.supabase, input.phone, input.organization_id as string,
          envelope.pending_menu.created_at, optionId)
        if (answer) {
          finalStatus = 'success'
          finalStage = 'menu_lifecycle_app_path'
          reply = answer
          return output()
        }
      }

      if (optionId.startsWith('possible_duplicate:')) {
        const applied = await applyDuplicateChoice({
          supabase: input.supabase, phone: input.phone,
          organizationId: input.organization_id as string, userId: input.user_id ?? null, optionId,
        })
        finalStatus = 'success'
        finalStage = applied.ok ? `menu_duplicate_${applied.outcome}` : `menu_duplicate_${applied.reason}`
        reply = duplicateAppliedNotice(applied)
        return output()
      }

      if (optionId.startsWith(INVOICE_CHOICE_PREFIX)) {
        await commitInvoiceChoice(optionId)
        return output()
      }

      // Cartão em dúvida: o lançamento já existe, falta só a fatura certa.
      if (optionId.startsWith(CARD_CHOICE_OPTION_PREFIX)) {
        const applied = await applyCardChoice({
          supabase: input.supabase,
          organizationId: input.organization_id as string,
          phone: input.phone,
          optionId,
        })
        finalStatus = 'success'
        if (!applied.ok) {
          finalStage = `menu_card_choice_${applied.reason}`
          console.warn('[card_choice_not_applied]', JSON.stringify({
            trace_id: trace.trace_id, option_id: optionId, reason: applied.reason,
          }))
          reply = applied.reason === 'expired'
            ? 'Essa pergunta do cartão já expirou aqui do meu lado. Se quiser, me diz "muda o cartão do <lançamento> pro <cartão>" que eu ajusto. 🙂'
            : applied.reason === 'invoice_paid'
            ? '💳 Não liguei o cartão porque a fatura de destino já consta como paga. Você pode conferir e ajustar pelo app. 🧡'
            : applied.reason === 'target_gone'
            ? 'Esse lançamento não está mais aqui — parece que foi apagado depois que eu perguntei. Se quiser registrar de novo, é só me mandar. 🙂'
            : 'Não consegui vincular esse cartão agora. Me diz o nome do cartão que eu tento de novo. 🙂'
          return output()
        }
        if (applied.outcome === 'declined') {
          finalStage = 'menu_card_choice_declined'
          reply = '👍 Beleza, deixei sem cartão. Se depois quiser vincular, é só me dizer qual é.'
          return output()
        }
        finalStage = 'menu_card_choice_linked'
        const alvo = applied.description ? `*${applied.description}*` : 'o lançamento'
        const parcelas = applied.entries <= 1 && applied.rows > 1 ? ` (${applied.rows} parcelas)` : ''
        console.info('[card_choice_linked]', JSON.stringify({
          trace_id: trace.trace_id, rows: applied.rows, entries: applied.entries,
        }))
        reply = applied.entries > 1
          ? `💳 Pronto — os ${applied.entries} lançamentos${applied.rows > applied.entries ? ` (${applied.rows} parcelas no total)` : ''} agora estão no *${applied.card_name}*, cada um na fatura certa.`
          : `💳 Pronto — ${alvo}${parcelas} agora está no *${applied.card_name}*, na fatura certa.`
        return output()
      }

      // O menu de edição não é executável aqui (a decisão precisa vir como
      // `editar` com fields). Cair no genérico "não entendi" seria mentira:
      // o usuário entendeu e escolheu. Falamos a verdade e damos o caminho.
      if (optionId.startsWith('edit_field:')) {
        finalStatus = 'success'
        finalStage = 'edit_field_unresolved'
        console.warn('[edit_field_menu_as_action]', JSON.stringify({
          trace_id: trace.trace_id, option_id: optionId,
          answered_by_name: !answeredEditField && !!pendingEditField,
        }))
        // A pergunta foi respondida (por número ou pelo nome da opção): ela
        // não pode continuar viva pedindo a mesma coisa no próximo turno.
        if (pendingEditField) {
          await clearEditFieldSlot(input.supabase, input.phone, input.organization_id as string)
        }
        reply = buildEditFieldUnresolvedReply({
          term: answeredEditField?.term
            ?? pendingEditField?.term
            ?? String(plan.menu_choice?.quote ?? '').trim(),
          optionId,
          targetDescription: envelope.quoted_target?.description
            ?? pendingEditField?.targetDescription
            ?? null,
        })
        return output()

      }

      const known = new Set<string>([MENU_OPTION_IDS.mediaDedupIgnore, MENU_OPTION_IDS.mediaDedupForce])
      if (!known.has(optionId)) {
        finalStage = 'menu_option_unknown'
        finalStatus = 'success'
        console.warn('[menu_option_unknown]', JSON.stringify({ trace_id: trace.trace_id, option_id: optionId }))
        reply = 'Não consegui entender qual opção você escolheu. Me diz com suas palavras o que você quer fazer que eu resolvo. 🙂'
        return output()
      }

      const choice = optionId === MENU_OPTION_IDS.mediaDedupForce ? 2 : 1
      const dedup = await consumeMediaDedupMenu(
        input.supabase, input.phone, input.organization_id as string, choice as 1 | 2,
      )
      if (!dedup) {
        finalStage = 'menu_slot_expired'
        finalStatus = 'success'
        reply = 'Essa pergunta já expirou aqui do meu lado. Se ainda quiser registrar, é só me mandar de novo. 🙂'
        return output()
      }
      const what = mediaDedupLabel(dedup.payload.message_type)
      if (dedup.acted === 'ignored') {
        console.info('[dedup_user_dismissed]', JSON.stringify({
          trace_id: trace.trace_id, phone: input.phone, message_type: dedup.payload.message_type,
        }))
        finalStage = 'menu_media_dedup_dismissed'
        finalStatus = 'success'
        reply = '👍 Beleza, ignorado. Se mudar de ideia, é só me mandar o lançamento de novo.'
        return output()
      }
      const { replayed } = await grantForceBypassAndReplay(
        input.supabase, input.phone, input.organization_id as string, dedup.payload,
      )
      console.info('[dedup_user_forced]', JSON.stringify({
        trace_id: trace.trace_id, phone: input.phone, replayed,
        message_type: dedup.payload.message_type,
      }))
      finalStage = replayed ? 'menu_media_dedup_forced_replay' : 'menu_media_dedup_forced'
      finalStatus = 'success'
      // Move I.70: quando o replay já foi enfileirado e acordado, o "2" recebe
      // apenas ✅ e o recibo real chega direto em seguida (sem bolha robótica).
      reply = replayed
        ? ''
        : `✅ Pode me mandar ${what} de novo agora que eu registro normalmente.`
      return output()
    }

    // Desfazer: o estado "antes" está na memória do turno. Não há IA aqui
    // porque não há o que interpretar — a IA já decidiu que é reversão.
    if (plan.action === 'desfazer') {

      const candidate = findUndoCandidate(
        envelope.turn_memory ?? [],
        plan.targets?.length
          ? envelope.recent_entries.find((e) => e.index === plan.targets[0])?.id ?? null
          : null,
      )
      if (!candidate?.before_state) {
        finalStage = 'undo_nothing_to_revert'
        finalStatus = 'success'
        reply = 'Não encontrei nenhuma alteração recente pra reverter aqui. 🙂\n\nSe quiser, me diga o que ficou errado que eu ajusto.'
        return output()
      }
      const snaps = extractUndoSnapshots(candidate.before_state)
        .filter((s) => String(s.id ?? '').trim().length > 0)
      if (!snaps.length) {
        finalStage = 'undo_nothing_to_revert'
        finalStatus = 'success'
        reply = 'Não encontrei nenhuma alteração recente pra reverter aqui. 🙂\n\nSe quiser, me diga o que ficou errado que eu ajusto.'
        return output()
      }
      const byOrg = new Map<string, Array<Record<string, unknown>>>()
      for (const snap of snaps) {
        const orgId = String(snap.organization_id ?? input.organization_id ?? '')
        if (!orgId) continue
        const list = byOrg.get(orgId) ?? []
        list.push(snap)
        byOrg.set(orgId, list)
      }
      const restoredIds: string[] = []
      let undoErrMsg: string | null = null
      for (const [orgId, orgSnaps] of byOrg.entries()) {
        const entries: Array<Record<string, unknown>> = []
        for (const snap of orgSnaps) {
          const targetId = String(snap.id ?? '')
          const targetTable = String(snap.__table ?? 'contas_pagar') as 'contas_pagar' | 'contas_receber'
          const { data: current } = await input.supabase
            .from(targetTable)
            .select('updated_at')
            .eq('id', targetId)
            .eq('organization_id', orgId)
            .maybeSingle()
          entries.push({
            operation: 'update',
            target_id: targetId,
            target_table: targetTable,
            expected_updated_at: current?.updated_at ?? null,
            changes: changesFromSnapshot(snap),
          })
          restoredIds.push(targetId)
        }
        const { error: undoError } = await input.supabase.rpc('commit_whatsapp_financial_turn', {
          p_organization_id: orgId,
          p_user_id: input.user_id,
          p_entries: entries,
        })
        if (undoError) {
          undoErrMsg = undoError.message
          break
        }
        if (candidate.action === 'cancelar') {
          const originIds = Array.from(new Set(
            orgSnaps
              .map((s) => String(s.origin_transaction_id ?? '').trim())
              .filter(Boolean),
          ))
          if (originIds.length > 0) {
            await input.supabase
              .from('transactions')
              .update({ status: 'approved', updated_at: new Date().toISOString() })
              .in('id', originIds)
              .eq('organization_id', orgId)
          }
        }
      }
      if (undoErrMsg) {
        finalStage = 'undo_failed'
        trace.metadata.undo_error = undoErrMsg
        reply = 'Tentei reverter aqui e não consegui concluir. Me diga como o lançamento deve ficar que eu ajusto na mão.'
        return output()
      }
      await input.supabase
        .from('whatsapp_turn_memory')
        .update({ undone_at: new Date().toISOString() })
        .eq('id', candidate.id)
      memory.entryRefs = restoredIds
      memory.before = candidate.after_state ?? null
      memory.after = candidate.before_state
      finalStage = 'undo_success'
      finalStatus = 'success'
      reply = snaps.length === 1
        ? `↩️ *Voltei como estava*\n\n${describeUndo(snaps[0])}`
        : `↩️ *Voltei como estavam (${snaps.length})*\n\n${describeUndoBatch(snaps)}`
      return output()
    }

    // I.62 — dúvida real entre fatura e compra parcelada: pergunta, nada gravado.
    if (plan.action === 'registrar' && plan.invoice_choice) {
      const held = await loadHeldBurstTurns(input.supabase, input.phone).catch(() => [])
      const lines = await persistInvoiceChoice(input.supabase, input.phone, input.organization_id as string, plan, {
        sameBurst: held.length > 0,
        burstOpen: input.burst_more_pending === true,
        traceId: trace.trace_id ?? null,
      })
      finalStage = 'invoice_choice_asked'
      finalStatus = 'success'
      memory.action = 'perguntar'
      console.info('[invoice_choice_asked]', JSON.stringify({ trace_id: trace.trace_id, lines }))
      reply = buildInvoiceChoiceQuestion(lines)
      return output()
    }

    if (plan.action === 'registrar' || plan.action === 'editar' || plan.action === 'cancelar') {

      const mutationPlan = authorization.mutationPlan ?? plan

      const committed = await timeStage(trace, 'execute', () => commitTurnPlan({
        plan: mutationPlan,
        envelope,
        input: {
          supabase: input.supabase,
          organization_id: input.organization_id as string,
          user_id: input.user_id as string,
          phone: input.phone,
          raw_message: input.raw_message,
          inbound_message_id: input.inbound_message_id,
          // Rajada: cada mídia da janela tem ID próprio. Sem esse mapa, os dois
          // áudios viravam lançamentos com o mesmo `source_message_id` e citar
          // "o segundo áudio" apontava para o primeiro.
          media_inputs: input.media_inputs ?? null,
          media_type: source,
          media_url: input.media_url,
          organization_type: input.org_type,
          has_multiple_spaces: (input.workspaces?.length ?? 0) > 1,
          // Move I.16 (Etapa B): workspace_id do item vira org REAL no commit.
          workspaces: input.workspaces,
          is_org_owner: input.is_org_owner,
        },
      }), { substage: 'atomic_committer' })
      trace.metadata.committer = committed
      // Referências do turno: sem isso a correção seguinte não sabe o que
      // exatamente foi persistido e volta a "procurar o mais parecido".
      const entryRefs = [
        ...(Array.isArray((committed as any).ledger_ids) ? (committed as any).ledger_ids : []),
        ...(Array.isArray((committed as any).affected_ids) ? (committed as any).affected_ids : []),
      ].filter(Boolean)
      trace.metadata.entry_refs = entryRefs
      memory.entryRefs = entryRefs.map(String)
      memory.before = Array.isArray((committed.before_state as Record<string, unknown> | null)?.__batch)
        ? (committed.before_state as Record<string, unknown>)
        : snapshotEntry(committed.before_state, committed.target_table ?? null)
      memory.after = Array.isArray((committed.after_state as Record<string, unknown> | null)?.__batch)
        ? (committed.after_state as Record<string, unknown>)
        : snapshotEntry(committed.after_state, committed.target_table ?? null)
      try {
        await input.supabase.from('whatsapp_turn_artifacts').upsert({
          // Identidade ESTÁVEL: uma mensagem = um artefato. Com o trace_id no
          // lugar, cada retry criava um artefato novo e a mesma mídia era lida
          // (e cobrada) de novo. Sem inbound_message_id, cai no trace.
          turn_id: input.inbound_message_id
            ? `msg:${input.inbound_message_id}`
            : `${trace.trace_id}:unified`,

          trace_id: trace.trace_id,
          organization_id: input.organization_id as string,
          user_id: input.user_id ?? null,
          phone: input.phone,
          source,
          // Memória do turno: pra áudio/imagem o texto útil é a transcrição,
          // não o placeholder "(áudio em anexo)". Sem isso, uma edição depois
          // não tem contra o que resolver — e pagaríamos STT de novo.
          raw_text: resolved.transcript ?? input.raw_message ?? null,
          transcript: resolved.transcript ?? null,
          // A leitura do próprio modelo É a transcrição: uma passada, uma
          // autoridade. Não existe STT de conferência para comparar contra.
          transcript_source: resolved.transcript ? 'model_literal_one_pass' : null,
          transcript_model: resolved.transcript ? resolved.model : null,
          items_expected: null,

          items_registered: plan.operations?.length ?? null,
          media_url: input.media_url ?? null,
          inbound_message_id: input.inbound_message_id ?? null,
          // Leitura canônica do turno: é ela que o complemento de dois turnos
          // reaproveita. Nunca a sentinela "(imagem em anexo)".
          extracted: {
            model_raw: resolved.raw_tool_arguments ?? null,
            plan,
            decision_diff: authorization.decisionDiff,
            committer: committed,
            reading: synthesizeReading(plan, resolved.transcript),
            source_readings: plan.source_readings ?? null,
          },

          unfilled_fields: [],
          entry_refs: entryRefs,
          model: 'turn-resolver',
        }, { onConflict: 'turn_id' })
        citableArtifactWritten = true

      } catch (e) {
        console.warn('[unified_artifact_persist_failed]', String((e as Error)?.message ?? e))
      }
      if (!committed.ok && (committed as { error?: string }).error === 'edit_already_applied') {
        // Pedido já atendido: estado atual do banco, nunca "não mudei nada" (Move I.56).
        finalStage = 'edit_already_applied'
        finalStatus = 'success'
        reply = (committed as { reply?: string }).reply ?? editNothingChangedNotice(URLS.bills)
        return output()
      }
      if (!committed.ok && (committed as { error?: string }).error === 'edit_fields_empty') {
        // Nada mudou: fato honesto, nunca o aviso de falha técnica (Move I.33).
        finalStage = 'edit_nothing_changed'
        finalStatus = 'success'
        reply = editNothingChangedNotice(URLS.bills)
        return output()
      }
      if (!committed.ok && (committed as { error?: string }).error === 'mutation_target_not_found') {
        // Alvo inexistente ao cancelar/editar: fato honesto, sem falha falsa (Move I.52).
        finalStage = 'mutation_target_not_found'
        finalStatus = 'success'
        reply = cancelTargetNotFoundNotice(URLS.transactions, plan.action === 'cancelar' ? 'cancelar' : 'editar')
        return output()
      }
      if (!committed.ok || !committed.reply) {
        finalStage = 'atomic_commit_failed'
        return output()
      }
      finalStage = 'atomic_commit_success'
      finalStatus = 'success'
      reply = committed.reply
      // O usuário escolheu "categoria" e disse um termo que a organização não
      // tem. Aplicamos o vizinho mais próximo — e contamos isso na cara limpa,
      // com o caminho pra criar a categoria de verdade.
      if (classificationRequestTerm) {
        const after = (committed.after_state ?? {}) as Record<string, unknown>
        const note = buildClassificationHonestyNote({
          requestedTerm: classificationRequestTerm,
          appliedCategory: (after.category_display_name ?? after.categoria ?? after.category) as string | null,
          appliedSubcategory: (after.subcategory_display_name ?? after.subcategoria ?? after.subcategory) as string | null,
        })
        if (note) reply = `${reply}\n\n${note}`
      }

      // Lote grande: listar 11+ recibos no WhatsApp é ilegível. Os lançamentos
      // já estão gravados — o Magic Link só abre a tela de conferência.
      const registered = committed.registered_items ?? []
      // Move A.5 — o rodapé do recibo tem orçamento: pergunta viva, cobertura
      // e avisos são fato e marcam o rodapé como ocupado; bloco educativo é
      // candidato e entra no MÁXIMO um, só quando nenhum fato falou.
      const footer = createReceiptFooter()
      const hasInlineReceiptFooter = /\n(?:⚠️|💡) _/.test(reply)
      if (plan.action === 'registrar' && registered.length >= MAGIC_LINK_MIN_ITEMS) {
        const link = await createRegisteredReviewLink({
          supabase: input.supabase,
          organizationId: input.organization_id as string,
          userId: input.user_id as string,
          phone: input.phone,
          source,
          items: registered,
        })
        if (link) {
          finalStage = 'atomic_commit_success_magic_link'
          reply = link
          trace.metadata.magic_link = { items: registered.length }
        }
      }
      if (appOnlyReply) {
        if (finalStage === 'atomic_commit_success') {
          finalStage = 'atomic_commit_success_with_app_redirect'
        }
        reply = `${reply}\n\n${appOnlyReply}`
      }

      // Cobertura incompleta nunca sai silenciosa: o usuário precisa saber o
      // que NÃO virou lançamento.
      //
      // PROIBIDO montar essa frase aqui. O verificador local devolve FATO
      // estruturado e a fala nasce em `failureNotice.ts` — ecoar o retorno cru
      // já vazou o raciocínio do modelo (12/08/2026, trace 02f37aa4) e o código
      // interno `amount_not_in_reading:Energético` (03/09/2026, trace d9e6d732).
      const coverageGaps = [
        ...(plan.coverage_missing ?? []).filter(Boolean),
        // Move I.54: "recebi o salário e paguei 50 de luz" — a luz grava e o
        // salário (fato sem valor) vira aviso, nunca some em silêncio.
        ...(plan.action === 'registrar' && registered.length > 0
          ? noAmountCoverageGaps(plan.dropped_no_amount_terms)
          : []),
      ]
      if (plan.action === 'registrar' && (plan.coverage_complete === false || (plan.dropped_no_amount_terms?.length ?? 0) > 0) && coverageGaps.length) {
        const notice = coverageIncompleteNotice(coverageGaps as any)
        if (notice) {
          separateNotices.add(notice)
          footer.markBusy()
        }
      }

      // Move I.45 — total impresso em print/lista maior que o registrado.
      // Move I.46 — sai em mensagem própria (separate_notices) para nunca
      // ficar escondido no "Ler mais" de recibos longos.
      // Código só mede a diferença sobre um total ancorado; nunca cria gasto pela diferença.
      if (plan.action === 'registrar' && typeof plan.printed_total === 'number' && plan.printed_total > 0 && registered.length > 0) {
        const registeredTotal = registered.reduce((acc, r) => acc + Number(r.amount_total || 0), 0)
        // Se este turno registrou apenas o(s) item(ns) faltante(s) de um print
        // anterior, a soma deste turno + o lote anterior fecha exatamente o
        // `printed_total` (aritmética pura — evita falso aviso de lacuna).
        const primaryDir = registered[0]?.type === 'income' ? 'income' : 'expense'
        const recentSameDir = (envelope.recent_entries ?? []).filter((e) => e.direction === primaryDir)
        const recentAllSum = recentSameDir.reduce((acc, e) => acc + Number(e.amount || 0), 0)
        const lastTurnRefs = new Set(
          (envelope.turn_memory ?? [])
            .find((m) => Array.isArray(m.entry_refs) && m.entry_refs.length > 0)
            ?.entry_refs ?? [],
        )
        const lastTurnSum = lastTurnRefs.size > 0
          ? recentSameDir
              .filter((e) => lastTurnRefs.has(e.id))
              .reduce((acc, e) => acc + Number(e.amount || 0), 0)
          : 0
        const gapNotice = buildPrintedTotalGapNotice(
          plan.printed_total,
          registeredTotal,
          undefined,
          [lastTurnSum, recentAllSum],
        )
        if (gapNotice) {
          separateNotices.add(gapNotice)
          footer.markBusy()
          console.info('[printed_total_gap_noticed]', JSON.stringify({
            trace_id: trace.trace_id,
            printed_total: plan.printed_total,
            registered_total: registeredTotal,
            diff: Math.round((plan.printed_total - registeredTotal) * 100) / 100,
          }))
        }
      }



      // Lançamento sem objeto ("gastei 57") é legítimo: tem casa própria e o
      // recibo sai limpo. A dica de como detalhar aparece no MÁXIMO 1x/30 dias
      // por organização — ensinar sim, cobrar não.
      //
      // Move I.22: a dica AFIRMA um destino ("guardo em Outros › Sem detalhe
      // informado"). Ela só pode sair quando esse destino é o real — item sem
      // título dito E sem casa de classificação. Com "Bistek Supermercados" em
      // Alimentação › Supermercado, a mesma mensagem mostrava o fato e negava
      // o fato (26/08/2026, trace b222db8a).
      const noDetailForReal = (plan.operations ?? []).some((raw) => {
        const it = raw as any
        return it?.no_detail === true
          && isNeutralTitle(it?.description)
          && isGenericClassification(it?.category_slug, it?.subcategory_slug)
      })
      if (plan.action === 'registrar' && noDetailForReal) {

        const { maybeNoDetailTip } = await import('../_shared/whatsapp/noDetailTip.ts')
        const tip = await maybeNoDetailTip(input.supabase, {
          organization_id: String(input.organization_id ?? ''),
          phone: input.phone,
        })
        // Move A.5: a dica é candidata do rodapé, não emenda direta.
        if (tip) footer.offerEducational(`\n\n${tip}`)
      }

      // ── Avisos pós-registro ────────────────────────────────────────────
      // Aviso não é decisão de IA: é aritmética do que ACABOU de ser gravado
      // (orçamento estourado, fatura perto do teto, gasto atípico). O motor é
      // o mesmo de sempre (`buildPostRegistrationAlerts`); o caminho novo só
      // tinha deixado de chamá-lo — por isso sumiu igual em texto, áudio e
      // imagem. Menu do motor fica DESLIGADO: uma pergunta viva por vez.
      if (plan.action === 'registrar' && registered.length) {
        try {
          const collected: Array<PostRegAlertEntry & { key: string }> = []
          for (const item of registered) {
            // Abatimento na fatura não estoura orçamento nem limite (I.54).
            if (Number(item.amount_total ?? 0) < 0) continue
            const out = await buildPostRegistrationAlerts(input.supabase, String(input.organization_id ?? ''), {
              amount: Number(item.amount_total ?? 0),
              category: item.category,
              subcategory: item.subcategory,
              categoryDisplay: item.category_display_name ?? null,
              subcategoryDisplay: item.subcategory_display_name ?? null,
              credit_card_id: item.credit_card_id ?? null,
              credit_card_name: item.card_name ?? null,
              billing_month: item.billing_month ?? null,
              description: item.description ?? null,
              today: todayBRT(),
              excludeId: item.persisted_id,
              user_id: input.user_id ? String(input.user_id) : null,
              phone: input.phone ? String(input.phone) : null,
            })
            for (const a of out.alerts ?? []) {
              if (!String(a.text ?? '').trim()) continue
              // Lote com 3 compras no mesmo orçamento estourado = UMA linha.
              const key = `${a.kind ?? 'x'}:${(a.label ?? '').toLowerCase()}`
              if (collected.some((c) => c.key === key)) continue
              collected.push({ ...a, key })
            }
          }
          // Move I.14 — o pipeline NÃO monta copy de aviso: o bloco inteiro
          // (régua, ordem por gravidade, teto de 3 linhas e contador do resto)
          // sai do formatador único em `_shared/messages.ts`.
          const alertBlock = formatAlertBlock(collected)
          if (alertBlock.trim()) {
            reply = `${reply}${alertBlock}`
            footer.markBusy()
          }
        } catch (e) {
          // Aviso nunca derruba recibo: o lançamento já está gravado.
          console.warn('[alerts_failed]', String((e as Error)?.message ?? e))
        }
      }



      // Cartão em dúvida NUNCA vira campo vazio em silêncio (traces e5ce949f /
      // 2582c089). O lançamento já está gravado; aqui a dúvida vira pergunta
      // com os cartões REAIS da org, e a resposta é resolvida pela IA no turno
      // seguinte via <MENU_PENDENTE>.
      // Move I.42: a IA apontou um recente parecido. O dinheiro já está
      // gravado; o código só confere o índice e pergunta com fatos do banco.
      let duplicateAsked = false
      if (plan.action === 'registrar') {
        const dupIdx = (plan.operations ?? []).findIndex((op) => op.possible_duplicate_of && !op.installments)
        const dupOp = dupIdx >= 0 ? plan.operations[dupIdx] : null
        const previous = dupOp ? envelope.recent_entries.find((e) => e.index === dupOp.possible_duplicate_of) : null
        const created = dupIdx >= 0 ? registered[dupIdx] : null
        if (dupOp && previous && created?.persisted_id && previous.id !== created.persisted_id &&
            (created.persisted_table === 'contas_pagar' || created.persisted_table === 'contas_receber')) {
          const q = buildDuplicateQuestion({
            organizationId: (created.org_id as string) || (input.organization_id as string),
            previous: { id: previous.id, description: previous.description, amount: previous.amount, created_at: previous.created_at },
            created: { id: String(created.persisted_id), table: created.persisted_table, description: created.description ?? null },
          })
          try {
            await persistDuplicateQuestion(input.supabase, input.phone, input.organization_id as string, q.slot)
            reply = `${reply}${q.text}`
            footer.markBusy()
            duplicateAsked = true
            console.info('[duplicate_question_asked]', JSON.stringify({ trace_id: trace.trace_id, previous_index: dupOp.possible_duplicate_of }))
          } catch (err) {
            console.warn('[duplicate_question_failed]', String((err as Error)?.message ?? err))
          }
        } else if (dupOp) {
          // Suspeita sem prova não trava ninguém: fica gravado, só observável.
          console.info('[duplicate_hint_unverified]', JSON.stringify({ trace_id: trace.trace_id, index: dupOp.possible_duplicate_of }))
        }
      }

      if (!duplicateAsked && plan.action === 'registrar' && registered.some((r) => !r.card_name)) {
        // Lote: a dúvida de cartão cobre TODOS os itens sem cartão do turno,
        // não só o primeiro (13/09/2026: lote de 3 compras, pergunta única,
        // só o primeiro lançamento trocou de cartão).
        const doubtIndexes: number[] = []
        ;(plan.operations ?? []).forEach((item, idx) => {
          if (item.card_state === 'ambiguous' || item.card_state === 'unresolved') {
            doubtIndexes.push(idx)
          }
        })
        const doubtIndex = doubtIndexes.length > 0 ? doubtIndexes[0] : -1
        const doubtItem = doubtIndex >= 0 ? plan.operations[doubtIndex] : null
        const target = doubtIndex >= 0 ? registered[doubtIndex] ?? null : null
        const extraTargets = doubtIndexes.slice(1)
          .map((idx) => ({ item: plan.operations[idx], reg: registered[idx] }))
          .filter(({ reg }) => reg?.persisted_id && reg.persisted_table === 'contas_pagar')
          .map(({ item, reg }) => ({
            id: String(reg!.persisted_id),
            table: 'contas_pagar' as const,
            description: reg!.description ?? item?.description ?? null,
          }))
        let asked = false

        if (doubtItem && target?.persisted_id && target.persisted_table === 'contas_pagar') {
          // Uma segunda IA recebia qualquer trecho ancorado (inclusive
          // "seguro da casa") já rotulado como emissor e podia criar vínculo
          // falso. O resolver é terminal: só candidatos apontados por ele
          // podem formar menu; dúvida sem candidatos fica sem cartão.
          const candidateCount = doubtItem.card_ambiguous_ids?.length ?? 0
          console.info('[card_repair_skipped]', JSON.stringify({
            trace_id: trace.trace_id,
            card_state: doubtItem.card_state,
            card_quote: doubtItem.card_quote ?? null,
            quote_grounded: doubtItem.card_quote_grounded ?? false,
            candidate_count: candidateCount,
            repair_eligible: false,
            repair_skip_reason: source === 'text'
              ? 'text_single_pass_only'
              : (candidateCount === 0 ? 'no_resolver_candidates' : 'resolver_state_is_terminal'),
          }))

          const question = asked ? null : buildCardQuestion({
            item: doubtItem,
            cards: envelope.cards,
            // A evidência lida (tela/áudio/texto) encurta o menu ao emissor.
            evidence: [
              (plan as { screen_context?: string }).screen_context ?? '',
              plan.source_reading ?? '',
              doubtItem.source_quote ?? '',
              input.raw_message ?? '',
            ].filter(Boolean).join('\n'),
            target: {
              id: String(target.persisted_id),
              table: 'contas_pagar',
              description: target.description ?? null,
            },
            extraTargets,
          })
          if (question) {
            try {
              await persistCardQuestion(
                input.supabase, input.phone, input.organization_id as string, question.slot,
              )
              reply = `${reply}${question.text}`
              asked = true
              footer.markBusy()
              console.info('[card_question_asked]', JSON.stringify({
                trace_id: trace.trace_id,
                state: doubtItem.card_state,
                options: question.slot.options.length,
              }))
            } catch (err) {
              console.warn('[card_question_persist_failed]', String((err as any)?.message ?? err))
            }
          } else {
            // "Não perguntei" nunca mais é invisível no trace.
            console.info('[card_question_skipped]', JSON.stringify({
              trace_id: trace.trace_id,
              state: doubtItem.card_state,
              card_quote: doubtItem.card_quote ?? null,
              org_cards: envelope.cards.length,
              reason: envelope.cards.length === 0 ? 'org_without_cards' : 'no_card_state_doubt',
            }))
          }

        }


        // Emissor lido que não existe no catálogo: nada a perguntar, mas cabe
        // o convite de cadastro.
        if (!asked) {
          const issuer = detectUnregisteredIssuer(doubtItem, envelope)
          if (issuer) {
            // Move A.5: convite de cadastro é candidato do rodapé.
            footer.offerEducational(buildCardEnrollmentHint(issuer))
            asked = true
          }
        }

        // Move C.1 — mecânica de pagamento dita sem emissor ("no cartão de
        // crédito"). Calado não é acolher (trace b5f80aeb): sem cartão na org,
        // convite com cadência durável; com cartão, UMA pergunta com os
        // cartões reais — citação genérica nunca vincula sozinha.
        if (!asked) {
          const methodIndex = (plan.operations ?? []).findIndex((item) =>
            !!detectPaymentMethodMention(item as never)
          )
          const methodItem = methodIndex >= 0 ? plan.operations[methodIndex] : null
          const methodTarget = methodIndex >= 0 ? registered[methodIndex] ?? null : null

          if (methodItem && methodTarget && !methodTarget.card_name) {
            if (envelope.cards.length === 0) {
              const allowed = await claimNotice(input.supabase, {
                organization_id: String(input.organization_id ?? ''),
                phone: input.phone,
                key: 'card_payment_method_without_cards',
                ttlSeconds: 30 * 24 * 60 * 60,
              })
              console.info('[payment_method_notice]', JSON.stringify({
                trace_id: trace.trace_id,
                quote: methodItem.payment_method_quote ?? null,
                org_cards: 0,
                delivered: allowed,
              }))
              if (allowed) footer.offerEducational(buildPaymentMethodEnrollmentHint())
            } else if (methodTarget.persisted_id && methodTarget.persisted_table === 'contas_pagar') {
              const question = buildCardQuestion({
                // Estado de dúvida SEM emissor: o menu sai com os cartões reais
                // da org e o usuário decide. Nenhum vínculo automático.
                item: { card_state: 'unresolved' },
                cards: envelope.cards,
                target: {
                  id: String(methodTarget.persisted_id),
                  table: 'contas_pagar',
                  description: methodTarget.description ?? null,
                },
              })
              if (question) {
                try {
                  await persistCardQuestion(
                    input.supabase, input.phone, input.organization_id as string, question.slot,
                  )
                  reply = `${reply}${question.text}`
                  footer.markBusy()
                  console.info('[payment_method_question_asked]', JSON.stringify({
                    trace_id: trace.trace_id,
                    quote: methodItem.payment_method_quote ?? null,
                    options: question.slot.options.length,
                  }))
                } catch (err) {
                  console.warn('[payment_method_question_persist_failed]', String((err as any)?.message ?? err))
                }
              }
            }
          }
        }
      }

      // Disputa DECLARADA pelo modelo (contrato): ele hesitou entre opções do
      // catálogo e disse quais. O lançamento já está gravado; a dúvida vira
      // menu numerado com as opções REAIS que ele apontou. Nenhuma segunda
      // chamada de modelo — o desempate é do usuário.
      if (plan.action === 'registrar') {
        const disputeIndex = (plan.operations ?? []).findIndex(
          (item) => Array.isArray((item as { classification_dispute?: string[] }).classification_dispute)
            && ((item as { classification_dispute?: string[] }).classification_dispute?.length ?? 0) >= 2,
        )
        const disputeTarget = disputeIndex >= 0 ? registered[disputeIndex] ?? null : null
        if (disputeIndex >= 0 && disputeTarget?.persisted_id && disputeTarget.persisted_table) {
          const question = buildClassificationDisputeQuestion({
            disputeIds: (plan.operations[disputeIndex] as { classification_dispute?: string[] }).classification_dispute ?? [],
            catalogIds: envelope.catalog_ids ?? {},
            target: {
              id: String(disputeTarget.persisted_id),
              table: disputeTarget.persisted_table as 'contas_pagar' | 'contas_receber',
              description: disputeTarget.description ?? null,
            },
          })
          if (question) {
            try {
              await persistClassificationDisputeQuestion(
                input.supabase, input.phone, input.organization_id as string, question.slot,
              )
              reply = `${reply}${question.text}`
              footer.markBusy()
              console.info('[classification_dispute_asked]', JSON.stringify({
                trace_id: trace.trace_id,
                options: question.slot.options.length,
              }))
            } catch (err) {
              console.warn('[classification_dispute_persist_failed]', String((err as any)?.message ?? err))
            }
          }
        }
      }





      // Dica de status — Move A.5: fonte única (`buildStatusEducationHint` em
      // waStatusResolution.ts) com a MESMA trava durável do aviso de conflito
      // (`status_pref:<direção>`, 30 dias, 2× na vida): conflito e educação
      // são o mesmo fato e nunca aparecem duas vezes — nem na mesma bolha.
      //
      // A dica AFIRMA um fato ("entram como pendentes"), então lê a
      // preferência da org que GRAVOU (`org_id` do item), nunca a org aberta
      // no painel: em quem tem dois espaços, o recibo dizia "pago" e a dica
      // dizia "pendente" na mesma mensagem (03/09/2026, trace d9e6d732).
      if (plan.action === 'registrar' && registered.length > 0) {
        // Move I.47: conflito de status em lote é avisado NO MÁXIMO UMA vez no
        // recibo, sequencialmente (sem corrida em Promise.all), com espaçamento
        // limpo (\n\n) e ocupando o rodapé único (`footer.markBusy()`).
        const firstConflict = committed.status_conflict_targets?.[0]
        if (firstConflict) {
          const conflictNotice = await buildStatusPreferenceNotice(input.supabase, {
            organization_id: firstConflict.organization_id,
            phone: input.phone,
            direction: firstConflict.direction,
          })
          if (conflictNotice.trim()) {
            reply = `${reply}\n\n${conflictNotice.trim()}`
            footer.markBusy()
          }
        }

        const writeOrgId = (registered[0]?.org_id ?? input.organization_id) as string
        const writeDirection = (registered[0]?.type === 'income' ? 'income' : 'expense') as 'expense' | 'income'

        // Espaço de empresa que nunca escolheu: a Axia PERGUNTA uma vez, em vez
        // de ficar explicando um padrão que ninguém decidiu. A pergunta é fato
        // do turno (ocupa o rodapé) e a resposta grava a decisão com autor.
        //
        // O tipo sai do espaço que GRAVOU (Move I.16/I.23 — o envelope
        // descreve o destino), nunca do espaço aberto no painel: lançamento
        // que cai na empresa por citação também precisa da decisão.
        const writeOrgType = String(
          envelope.workspaces?.find((w) => w.orgId === writeOrgId)?.type
            ?? (writeOrgId === input.organization_id ? input.org_type : null)
            ?? '',
        ).toLowerCase()
        // Uma pergunta por turno: se um fato já falou (cartão, disputa,
        // cobertura, avisos), esta espera o próximo lançamento — ela não
        // tem pressa e o espaço não expira.
        const isCompanyWrite = writeOrgType === 'company' && !footer.isBusy()
        let askedStatusDecision = false
        if (isCompanyWrite) {
          const decision = await readStatusDecision(input.supabase, writeOrgId)
          // I.22 — aviso repetido é ruído: pergunta pendente não se repete e a
          // cadência mora em claimNotice (7 dias, no máximo 3 na vida).
          const alreadyPending = !decision.decided
            && !!(await loadStatusDecisionSlot(input.supabase, input.phone).catch(() => null))
          const mayAsk = !decision.decided && !alreadyPending && await claimNotice(input.supabase, {
            organization_id: writeOrgId,
            phone: input.phone,
            key: 'status_decision',
            ttlSeconds: 7 * 24 * 3600,
            maxLifetime: 3,
            scope: 'org',
          })
          if (mayAsk) {
            const question = buildStatusDecisionQuestion(writeOrgId)
            try {
              await persistStatusDecisionQuestion(input.supabase, input.phone, writeOrgId, question.slot)
              reply = `${reply}${question.text}`
              footer.markBusy()
              askedStatusDecision = true
              console.info('[status_decision_asked]', JSON.stringify({
                trace_id: trace.trace_id,
                organization_id: writeOrgId,
              }))
            } catch (err) {
              console.warn('[status_decision_persist_failed]', String((err as any)?.message ?? err))
            }
          }
        }

        if (!askedStatusDecision) {
          footer.offerEducational(() =>
            buildStatusEducationHint(input.supabase, {
              organization_id: writeOrgId,
              phone: input.phone,
              direction: writeDirection,
            })
          )
        }
      }

      // Move A.5 — a voz extra entra UMA vez, no fim, e só quando o turno não
      // pediu nada (pergunta, cobertura ou avisos já ocuparam o rodapé).
      // Move I.35 — descoberta: uma dica por recurso, uma vez na vida, só se
      // a vaga única do rodapé ainda estiver livre (status tem precedência).
      if (plan.action === 'registrar' && registered.length > 0) {
        footer.offerEducational(discoverTipCandidate(input.supabase, {
          organization_id: input.organization_id as string,
          phone: input.phone,
          items: registered as any,
          source: String(source ?? 'text'),
        }))
        // Move I.70: dica contextual de ajuste entra pelo orçamento único do
        // rodapé, com cadência durável (1x/14 dias, máx 3x na vida). Nunca
        // empilha sobre alertas, perguntas ou avisos inline do recibo.
        if (!hasInlineReceiptFooter) {
          footer.offerEducational(async () => {
            const allowed = await claimNotice(input.supabase, {
              organization_id: String(registered[0]?.org_id ?? input.organization_id ?? ''),
              phone: input.phone,
              key: 'contextual_edit_hint',
              ttlSeconds: 14 * 24 * 3600,
              maxLifetime: 3,
              scope: 'phone',
            })
            if (!allowed) return ''
            return buildContextualEditHint(
              registered.map((r) => ({
                type: r.type,
                card_name: r.card_name,
                description: r.description,
                amount_total: r.amount_total,
              })),
              (envelope.cards?.length ?? 0) > 0,
            )
          })
        }
      }
      // Acréscimo I.64 — entrada sem prova anotada como despesa deixa de ser
      // muda: UM aviso por recibo (mesmo em lote), só com o rodapé livre
      // (pergunta viva vence), e ele ocupa a vaga da dica educativa.
      if (plan.action === 'registrar' && registered.length > 0 && !footer.isBusy()) {
        const downgraded = (plan.operations ?? []).filter((raw) => (raw as any)?.income_direction_unanchored === true).length
        const directionNotice = incomeDowngradeNotice(downgraded)
        if (directionNotice) {
          reply = `${reply}\n\n${directionNotice}`
          footer.markBusy()
        }
      }
      const educational = await footer.renderEducational()
      if (educational) {
        reply = `${reply}${educational.startsWith('\n') ? educational : `\n\n${educational}`}`
      }

      // I.22 — rajada com fatos E pergunta: a mesma decisão (register_entries)
      // traz a consulta junto. Grava primeiro; responde depois, já contando
      // com o que acabou de entrar. Falha da consulta nunca desfaz o registro.
      if (plan.query_topic && plan.query_topic !== 'help') {
        try {
          const mapping = mapTurnPlanToIntent({ ...plan, action: 'consultar' } as any, {
            recentEntries: envelope.recent_entries,
            catalogIds: envelope.catalog_ids,
            categoryIds: envelope.category_ids,
          })
          const followScope = mapping ? await loadMemberScope(input.supabase, input.user_id, input.organization_id as string) : null
          if (mapping && followScope?.canViewOrgFinance) {
            const executed = await timeStage(trace, 'execute', () => executeIntent({
              supabase: input.supabase,
              organization_id: input.organization_id as string,
              user_id: input.user_id as string,
              phone: input.phone,
              intent: mapping.intent as any,
              ctx: { trace_id: trace.trace_id },
            }), { substage: 'follow_up_query' })
            if (executed.ok && executed.kind === 'query_result') {
              const sData = executed.data as any
              if (sData?.topic === 'savings_insight' && sData?.portrait?.level >= 1) {
                const advice = await composeSavingsAdvice({
                  portrait: sData.portrait,
                  userMessage: input.raw_message,
                  userName: input.user_name,
                  incomeJustSaved: typeof sData.income_just_saved === 'number' ? sData.income_just_saved : null,
                  supabase: input.supabase,
                  organizationId: input.organization_id as string,
                  phone: input.phone,
                  traceId: trace.trace_id,
                })
                if (advice) sData.advice_text = advice
              }
              const answer = renderQueryResult(String(executed.data?.topic ?? plan.query_topic), executed.data, {
                userName: input.user_name,
                categoryLabels: envelope.category_labels,
                subcategoryLabels: envelope.subcategory_labels,
              })
              reply = `${reply}\n\n${answer}`
            }
          }
        } catch (err) {
          console.warn('[follow_up_query_failed]', String((err as any)?.message ?? err))
        }
      }
      // Move I.43 — compromisso que acompanha o registro: grava depois do
      // dinheiro, no mesmo recibo. Falha da agenda nunca desfaz o registro.
      if (plan.agenda_requests?.length) {
        const agendaText = await runAgenda(plan.agenda_requests, { compact: true })
        if (agendaText) reply = `${reply}\n\n${agendaText}`
      }
      return output()
    }

    if (plan.action === 'consultar') {
      // Sonda: citação de recibo virando consulta é o sintoma do P0 06/08
      // ("Pagamento da fatura da neo" apontando um Pix virou relatório).
      if (envelope.quoted_target) {
        console.warn('[quoted_target_ignored_by_query]', JSON.stringify({
          trace_id: trace?.trace_id ?? null,
          topic: plan.query_topic ?? null,
          quoted_index: envelope.quoted_target.index,
        }))
      }
      // Pergunta sem tópico financeiro canônico ("qual a previsão do tempo?")
      // NÃO é consulta. O próprio modelo deveria ter respondido em "reply"
      // (CRITICAL_BLOCK:conversational_competence) — não existe segunda IA
      // social pra consertar isso aqui.
      // `help` não é consulta de dado: é conversa sobre o que a Axia faz.
      const mapping = plan.query_topic === 'help'
        ? null
        : mapTurnPlanToIntent(plan, {
          recentEntries: envelope.recent_entries,
          catalogIds: envelope.catalog_ids,
          categoryIds: envelope.category_ids,
        })
      if (!mapping) {
        const spoken = plan.reply?.trim()
        if (spoken) {
          finalStage = 'conversation'
          finalStatus = 'success'
          reply = spoken
          return output()
        }
        console.warn('[query_without_topic_and_without_reply]', JSON.stringify({
          trace_id: trace.trace_id,
          topic: plan.query_topic ?? null,
        }))
        finalStage = 'query_contract_invalid'
        reply = readFailureReply(null)
        return output()
      }
      // Escopo do colaborador: em empresa, sem "ver financeiro", nenhuma
      // consulta de números roda — resposta honesta, sem vazar total da empresa.
      const queryScope = await loadMemberScope(input.supabase, input.user_id, input.organization_id as string)
      if (!queryScope.canViewOrgFinance) {
        console.info('[member_scope_query_denied]', JSON.stringify({ trace_id: trace.trace_id, topic: plan.query_topic ?? null }))
        finalStage = 'query_member_scope'
        finalStatus = 'success'
        reply = MEMBER_SCOPE_QUERY_NOTICE
        return output()
      }
      // I.26: consulta que falha no banco vira falha visível (readFailureReply),
      // nunca exceção que derruba o turno nem número zerado.
      const executed = await timeStage(trace, 'execute', () => executeIntent({
        supabase: input.supabase,
        organization_id: input.organization_id as string,
        user_id: input.user_id as string,
        phone: input.phone,
        intent: mapping.intent as any,
        ctx: { trace_id: trace.trace_id },
      }).catch((e: unknown) => ({ ok: false, error: String((e as Error)?.message ?? e) }) as any), { substage: 'factual_query' })
      if (!executed.ok || executed.kind !== 'query_result') {
        console.warn('[query_execution_failed]', JSON.stringify({
          trace_id: trace.trace_id,
          topic: plan.query_topic ?? null,
          error: (executed as { error?: string }).error ?? null,
        }))
        finalStage = 'query_execution_failed'
        reply = readFailureReply(plan.reply)
        return output()
      }
      finalStage = 'query_success'
      finalStatus = 'success'
      const qData = executed.data as any
      if (qData?.topic === 'savings_insight' && qData?.portrait?.level >= 1) {
        const advice = await composeSavingsAdvice({
          portrait: qData.portrait,
          userMessage: input.raw_message,
          userName: input.user_name,
          incomeJustSaved: typeof qData.income_just_saved === 'number' ? qData.income_just_saved : null,
          supabase: input.supabase,
          organizationId: input.organization_id as string,
          phone: input.phone,
          traceId: trace.trace_id,
        })
        if (advice) qData.advice_text = advice
      }
      // I.71: os números já saem nesta mesma mensagem; não prefixa `plan.reply`
      // pré-leitura ("Vou conferir... Só um momento!"). `plan.reply` segue
      // vivo em `help`/conversa e em `readFailureReply(plan.reply)`.
      reply = renderQueryResult(String(executed.data?.topic ?? plan.query_topic), executed.data, {
        userName: input.user_name,
        categoryLabels: envelope.category_labels,
        subcategoryLabels: envelope.subcategory_labels,
      })

      return output()
    }

    if (plan.action === 'perguntar' && plan.question?.trim()) {
      finalStage = 'clarification'
      finalStatus = 'success'
      reply = plan.question.trim()
      return output()
    }
    if (plan.action === 'conversar' && plan.agenda_requests?.length) {
      const agendaText = await runAgenda(plan.agenda_requests)
      finalStage = 'agenda'
      finalStatus = 'success'
      // 1 balão, 1 voz: o recibo da agenda já carrega o fato gravado com tom
      // acolhedor; não concatena `plan.reply` para nunca repetir título/dia/hora.
      reply = agendaText ?? HONEST_FAILURE
      return output()
    }
    if (plan.action === 'conversar' && plan.reply?.trim()) {
      finalStage = 'conversation'
      finalStatus = 'success'
      reply = plan.reply.trim()
      return output()
    }

    // Plano sem rota e sem resposta: NÃO existe segunda IA social nem persona
    // paralela. Conversa é competência do próprio resolve_turn
    // (CRITICAL_BLOCK:conversational_competence). Chegar aqui é falha
    // operacional — e falha operacional se admite, não se disfarça de papo.
    console.warn('[turn_plan_without_reply]', JSON.stringify({
      trace_id: trace.trace_id,
      action: plan.action ?? null,
    }))

    finalStage = 'unsupported_plan'
    // Se a IA escreveu alguma coisa, a fala dela vai na frente: a copy do
    // código nunca substitui a voz da Axia (critério de aceite do plano mestre).
    {
      const spoken = plan.reply?.trim()
      if (spoken) reply = `${spoken}\n\n_Não consegui concluir essa parte agora. Pode me mandar de novo?_`
    }
    return output()
  } catch (error) {
    trace.metadata.unified_error = error instanceof Error ? error.message : String(error)
    finalStage = 'unified_exception'
    return output()
  } finally {
    trace.metadata.final_stage = finalStage
    // Move I.49 — Avisos informativos de 80% e 100% do pool (1× por faixa no mês
    // via `claimNotice`), só em turnos concluídos e sem disputar a vaga de ação.
    const currentOutput = builtOutputRef.current
    if (
      currentOutput &&
      finalStatus === 'success' &&
      !finalStage.startsWith('gate_') &&
      !separateNotices.hasAny() &&
      input.organization_id &&
      input.phone
    ) {
      try {
        const poolNotice = await maybeBuildPoolUsageNotice(input.supabase, {
          organizationId: input.organization_id as string,
          phone: input.phone,
        })
        if (poolNotice && separateNotices.add(poolNotice.text)) {
          currentOutput.separate_notices = separateNotices.list()
          trace.metadata.pool_usage_notice = { band: poolNotice.band, addon_id: poolNotice.addonId ?? null }
        }
      } catch (error) {
        console.warn('[pool_usage_notice_failed]', error instanceof Error ? error.message : String(error))
      }
    }
    if (separateNotices.hasAny()) {
      trace.metadata.separate_notices = separateNotices.list()
    }
    // Memória do turno: gravada em TODO turno, inclusive no que falhou. É o
    // combustível do próximo turno ("é em 5x", "desfaz isso") e o rastro de
    // auditoria quando o áudio não vira lançamento.
    try {
      if (input.organization_id) {
        await recordTurnMemory({
          supabase: input.supabase,
          organization_id: input.organization_id as string,
          user_id: input.user_id ?? null,
          phone: input.phone,
          trace_id: trace.trace_id,
          source,
          raw_text: input.raw_message ?? null,
          media_url: input.media_url ?? null,
          transcript: memory.transcript,
          action: memory.action,
          plan: memory.plan,
          entry_refs: memory.entryRefs,
          before_state: memory.before,
          after_state: memory.after,
          stop_reason: finalStatus === 'success' && finalStage !== 'plan_amount_unanchored' && finalStage !== 'same_amount_edit_clarification' ? null : finalStage,

        })
      }
    } catch (error) {
      console.warn('[turn_memory_write_failed]', error instanceof Error ? error.message : String(error))
    }
    // Elo durável da mídia: TODO turno de áudio/imagem deixa artefato citável,
    // inclusive o que terminou em PERGUNTA. Enquanto a condição era
    // `finalStatus !== 'success'`, o turno de clarification (que é `success`)
    // não gravava nada — e quando o usuário citava justamente esse áudio, a
    // citação não achava alvo e virava copy genérica de fora de escopo
    // (19/08/2026, traces ddfbdffb → 0d23894d, "Faltou esse").
    try {
      const durableReading = synthesizeReading(memory.plan, memory.transcript)
        || (memory.transcript ?? '').trim()
      if (
        input.organization_id && input.inbound_message_id &&
        (source === 'audio' || source === 'image') &&
        // Auditoria (16/12/2026, trace ee11dceb): turno de mídia sem leitura
        // não deixava NADA — nem a resposta crua da IA. Agora basta a IA ter
        // respondido para o turno ficar auditável.
        !citableArtifactWritten && (durableReading || memory.modelRaw)
      ) {
        if (!memory.transcript) {
          console.info('[reading_persist_synthesized]', JSON.stringify({
            trace_id: trace.trace_id,
            source,
            reading_chars: durableReading.length,
          }))
        }
        await input.supabase.from('whatsapp_turn_artifacts').upsert({
          turn_id: `msg:${input.inbound_message_id}`,
          trace_id: trace.trace_id,
          organization_id: input.organization_id as string,
          user_id: input.user_id ?? null,
          phone: input.phone,
          source,
          raw_text: durableReading || null,
          transcript: memory.transcript,
          transcript_source: memory.transcript ? 'model_literal_one_pass' : null,
          media_url: input.media_url ?? null,
          inbound_message_id: input.inbound_message_id,
          extracted: {
            model_raw: memory.modelRaw,
            plan: memory.plan,
            stop_reason: finalStage,
            reading: durableReading,
          },
          entry_refs: [],
          model: 'turn-resolver',
        }, { onConflict: 'turn_id' })
      }
    } catch (error) {

      console.warn('[media_artifact_persist_failed]', error instanceof Error ? error.message : String(error))
    }

    try {
      const latency = Date.now() - trace.started_at
      const { flushTurn, getTurnCostSummary } = await import('../_shared/aiCostMeter.ts')
      const summary = getTurnCostSummary(trace.trace_id)
      if (summary && input.organization_id) {
        // Planos v9 / E3 — RÉGUA ÚNICA: quem cobra o turno é `debit_units`,
        // chamado por `meterAiCost` em CADA estágio do V3. O débito antigo em
        // `whatsapp_count` (chargeDynamicCreditsV3) saiu daqui porque cobrava
        // o MESMO turno duas vezes. O número mostrado é derivado do custo real
        // já debitado, não de uma segunda contagem.
        const { unitsFromUsd, getUsdPerUnit } = await import('../_shared/pricing.ts')
        let creditsUsed = 0
        try {
          const usdPerUnit = await getUsdPerUnit()
          creditsUsed = unitsFromUsd(summary.usd_total, usdPerUnit)
        } catch { /* best-effort: exibição, não cobrança */ }
        aiCost = {
          credits_used: creditsUsed,
          tokens_in_total: summary.tokens_in_total,
          tokens_out_total: summary.tokens_out_total,
          usd_total: summary.usd_total,
        }
      }
      flushTurn({
        supabase: input.supabase,
        trace_id: trace.trace_id,
        pipeline: 'unified',
        media_type: source,
        intent_type: String((trace.metadata.resolver as any)?.action ?? 'unknown'),
        short_circuit_stage: finalStage,
        latency_total_ms: latency,
        latency_ai_ms: trace.spans.filter((span) => span.stage === 'intent').reduce((sum, span) => sum + span.duration_ms, 0),
        retry_count: 0,
        organization_id: input.organization_id ?? null,
        phone: input.phone,
        cost_mode: 'unified',
        cache_hit: false,
      })
    } catch { /* telemetria nunca quebra o turno */ }
    await persistTrace(input.supabase, trace, { final_status: finalStatus, final_stage: finalStage })

    // Bancada de provas — arquiva o caso real (só falha e correção). Depois do
    // trace, best-effort, sem interferir em nada que o usuário já recebeu.
    try {
      await captureCaseIfNeeded({
        supabase: input.supabase,
        trace_id: trace.trace_id,
        organization_id: input.organization_id ?? null,
        phone: input.phone,
        source,
        raw_message: input.raw_message ?? null,
        transcript: memory.transcript,
        media_data_uri: input.media_data_uri ?? null,
        media_data_uris: input.media_data_uris ?? null,
        media_inputs: input.media_inputs ?? null,
        separate_texts: input.separate_texts ?? null,
        original_caption: input.original_caption ?? null,
        quoted_message_id: input.quoted_stanza_id ?? null,
        envelope: capturedEnvelope ?? {},
        plan: memory.plan,
        action: memory.action,
        final_status: finalStatus,
        final_stage: finalStage,
        latency_ms: Date.now() - trace.started_at,
        tokens_in: aiCost?.tokens_in_total ?? null,
        tokens_out: aiCost?.tokens_out_total ?? null,
        linked_media: !!(capturedEnvelope?.quoted_media || capturedEnvelope?.recent_media),
        pending_menu: !!capturedEnvelope?.pending_menu,
        axia_reply: separateNotices.hasAny()
          ? [reply, ...separateNotices.list()].filter(Boolean).join('\n\n')
          : (reply ?? null),

      })
    } catch (error) {
      console.warn('[case_capture_hook_failed]', error instanceof Error ? error.message : String(error))
    }

  }

  function output(): UnifiedPipelineOutput {
    const result: UnifiedPipelineOutput = {
      trace_id: trace.trace_id,
      reply_text: reply,
      ...(separateNotices.hasAny() ? { separate_notices: separateNotices.list() } : {}),
      passthrough: false,
      short_circuit_stage: finalStage,
      metadata: trace.metadata,
      retryable,
      media: { attempted: source !== 'text', source, transcription: null, fallback_used: false },
      ai_cost: aiCost,
    }
    builtOutputRef.current = result
    return result
  }
}