import { hasForgedPersistedItem } from '../_shared/whatsapp/reviewPersistedGuard.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { corsHeaders } from 'https://esm.sh/@supabase/supabase-js@2.95.3/cors'
import { z } from 'npm:zod@3.25.76'
import { reviewSessionAccess } from '../_shared/whatsapp/reviewSessionAccess.ts'
import { commitReviewBatchDraft, commitReviewBatchDraftCancel, commitReviewBatchDraftEditRegistered, commitReviewBatchDraftRecategorize, commitReviewBatchDraftSettle, type ReviewBatchDraft } from '../_shared/whatsappReview.ts'

type ErrorCode =
  | 'unauthorized'
  | 'invalid_payload'
  | 'invalid'
  | 'expired'
  | 'resolved'
  | 'cancelled'
  | 'wrong_org'
  | 'forbidden'
  | 'session_lookup_failed'
  | 'transaction_not_created'
  | 'transaction_not_confirmed'
  | 'transaction_visibility_mismatch'
  | 'transaction_value_mismatch'
  | 'origin_link_failed'
  | 'commit_failed'
  | 'internal_error'

type RecoveryAction = 'login' | 'request_new_link' | 'switch_account' | 'retry' | 'none'

type ApiResponse = {
  ok: boolean
  error_code?: ErrorCode
  error_message?: string
  recovery_action?: RecoveryAction
  session?: {
    id: string
    organization_id?: string
    status: string
    expires_at: string
    source: string
    draft: ReviewBatchDraft
  }
  status?: string
  committed?: unknown
  details?: unknown
}

type CommitResult = Awaited<ReturnType<typeof commitReviewBatchDraft>>

const ActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get'), token: z.string().min(20) }),
  z.object({ action: z.literal('cancel'), token: z.string().min(20) }),
  z.object({ action: z.literal('resolve'), token: z.string().min(20), draft: z.any() }),
])

async function sha256(input: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function json(body: ApiResponse, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function ok(body: Omit<ApiResponse, 'ok'>) {
  return json({ ok: true, ...body })
}

function fail(error_code: ErrorCode, error_message: string, recovery_action: RecoveryAction, details?: unknown) {
  return json({ ok: false, error_code, error_message, recovery_action, ...(details ? { details } : {}) })
}

function summarizeCommit(committed: CommitResult) {
  const batchItems = Array.isArray(committed?.batchItems) ? committed.batchItems : []
  const itemResults = Array.isArray(committed?.itemResults) ? committed.itemResults : []
  return {
    inserted_account_ids: Array.isArray(committed?.insertedAccountIds) ? committed.insertedAccountIds : [],
    inserted_transaction_ids: Array.isArray(committed?.insertedTransactionIds) ? committed.insertedTransactionIds : [],
    transaction_count: Array.isArray(committed?.insertedTransactionIds) ? committed.insertedTransactionIds.length : batchItems.length,
    contas_pagar_count: batchItems.filter((item: { table?: string | null }) => item?.table === 'contas_pagar').length,
    contas_receber_count: batchItems.filter((item: { table?: string | null }) => item?.table === 'contas_receber').length,
    item_result_count: itemResults.length,
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      console.warn('[whatsapp-review-session] missing bearer token')
      return fail('unauthorized', 'Faça login para abrir esta revisão.', 'login')
    }

    const userClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } },
    )
    const token = authHeader.replace('Bearer ', '')
    const { data: claimsData, error: claimsError } = await userClient.auth.getClaims(token)
    if (claimsError || !claimsData?.claims?.sub) {
      console.warn('[whatsapp-review-session] auth claims failed', { error: claimsError?.message ?? 'missing_sub' })
      return fail('unauthorized', 'Sua sessão expirou. Faça login novamente para continuar.', 'login')
    }

    const service = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const parsed = ActionSchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) {
      console.warn('[whatsapp-review-session] invalid payload', { details: parsed.error.flatten() })
      return fail('invalid_payload', 'Não foi possível validar os dados dessa revisão.', 'retry', parsed.error.flatten())
    }

    const accessTokenHash = await sha256(parsed.data.token)
    const tokenHashPreview = `${accessTokenHash.slice(0, 8)}…${accessTokenHash.slice(-6)}`
    // I.21: a função de banco é só do servidor desde 21/08. A leitura é feita
    // pelo cliente de servidor e o acesso é PROVADO aqui por vínculo
    // (organization_memberships), nunca pela tela aberta (profiles.organization_id).
    const userId = claimsData.claims.sub as string
    const { data: row, error: sessionError } = await service
      .from('whatsapp_review_sessions')
      .select('id, organization_id, created_by_user_id, phone, source, draft_payload, status, expires_at')
      .eq('access_token_hash', accessTokenHash)
      .maybeSingle()
    if (sessionError) {
      console.error('[whatsapp-review-session] session lookup failed', { userId, tokenHashPreview, error: sessionError.message })
      return fail('session_lookup_failed', 'Não consegui abrir este link agora. Tente de novo em instantes.', 'retry')
    }
    if (!row) {
      console.warn('[whatsapp-review-session] session token not found', { userId })
      return fail('invalid', 'Esse link não é válido ou foi alterado. Peça um novo no WhatsApp.', 'request_new_link')
    }

    const { data: membership } = await service
      .from('organization_memberships')
      .select('role, active')
      .eq('organization_id', row.organization_id)
      .eq('user_id', userId)
      .maybeSingle()
    const verdict = reviewSessionAccess({ userId, linkOwnerId: row.created_by_user_id, membership })
    if (verdict !== 'ok') {
      console.warn('[whatsapp-review-session] access denied', { userId, tokenHashPreview, verdict, organizationId: row.organization_id })
      return verdict === 'not_member'
        ? fail('wrong_org', 'Esse link pertence a outra conta da Axia. Entre com a conta do WhatsApp que pediu a revisão.', 'switch_account')
        : fail('forbidden', 'Esse link foi gerado para outra pessoa do seu espaço. Peça a sua revisão pelo seu WhatsApp.', 'request_new_link')
    }

    if (row.status === 'resolved') return fail('resolved', 'Esse lote já foi revisado e salvo com sucesso.', 'none')
    if (row.status === 'cancelled') return fail('cancelled', 'Essa revisão foi cancelada e o link não pode mais ser usado.', 'request_new_link')
    if (row.status === 'expired' || new Date(row.expires_at) <= new Date()) {
      if (row.status === 'open') {
        await service.from('whatsapp_review_sessions').update({ status: 'expired', updated_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'open')
      }
      return fail('expired', 'Esse acesso temporário expirou. Peça um novo link no WhatsApp.', 'request_new_link')
    }

    const session = {
      session_id: row.id,
      organization_id: row.organization_id,
      phone: row.phone,
      source: row.source,
      draft_payload: row.draft_payload,
      status: row.status,
      expires_at: row.expires_at,
    }

    const finalizeSession = async (status: 'resolved' | 'cancelled') => {
      const { data, error } = await service
        .from('whatsapp_review_sessions')
        .update({ status, consumed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', session.session_id)
        .eq('status', 'open')
        .select('id')
      if (error) return { error }
      if (!data || data.length === 0) return { error: { message: 'session_not_open' } }
      return { error: null }
    }

    if (parsed.data.action === 'get') {
      return ok({
        session: {
          id: session.session_id,
          organization_id: session.organization_id,
          status: session.status,
          expires_at: session.expires_at,
          source: session.source,
          draft: session.draft_payload,
        },
      })
    }

    if (parsed.data.action === 'cancel') {
      const { error } = await finalizeSession('cancelled')
      if (error) {
        console.error('[whatsapp-review-session] cancel finalize failed', {
          sessionId: session.session_id,
          userId: claimsData.claims.sub,
          error: error.message,
        })
        return fail('internal_error', 'Não foi possível cancelar esta revisão agora.', 'retry')
      }
      return ok({ status: 'cancelled' })
    }

    const draft = parsed.data.draft as ReviewBatchDraft
    if (!draft || !Array.isArray(draft.items) || draft.items.length === 0) {
      console.warn('[whatsapp-review-session] resolve received invalid draft payload', {
        sessionId: session.session_id,
        userId: claimsData.claims.sub,
        tokenHashPreview,
      })
      return fail('invalid_payload', 'Os itens dessa revisão não puderam ser validados.', 'retry')
    }

    console.info('[whatsapp-review-session] resolve requested', {
      sessionId: session.session_id,
      organizationId: session.organization_id,
      userId: claimsData.claims.sub,
      tokenHashPreview,
      itemCount: draft.items.length,
    })

    const { data: org } = await service
      .from('organizations')
      .select('id, type, created_by')
      .eq('id', session.organization_id)
      .maybeSingle()

    if (!org) {
      console.error('[whatsapp-review-session] resolve blocked because organization was not found', {
        sessionId: session.session_id,
        userId: claimsData.claims.sub,
        organizationId: session.organization_id,
      })
      return fail('forbidden', 'Não foi possível confirmar a organização desta revisão.', 'retry')
    }

    const draftMode = (draft as any).mode
    // Relatório é só leitura: não existe commit. Recusa explícita evita que
    // um payload forjado tente virar registro novo por essa porta.
    if (draftMode === 'report') {
      return fail('invalid_payload', 'Esse link é um relatório de leitura — não tem nada pra confirmar.', 'retry')
    }
    const isCancelMode = draftMode === 'cancel'

    // Lançamentos já gravados só podem ser tocados se estavam no rascunho que a
    // própria Axia salvou nesta sessão; id ou tabela trocados no envio são recusados.
    {
      const forged = hasForgedPersistedItem((session.draft_payload as any)?.items, draft.items)
      if (forged) {
        console.warn('[whatsapp-review-session] resolve blocked: persisted item not in stored draft', {
          sessionId: session.session_id,
        })
        return fail('invalid_payload', 'Esse link não pode alterar esses lançamentos. Peça um novo link no WhatsApp.', 'request_new_link')
      }
    }
    const isRecategorizeMode = draftMode === 'recategorize'
    const isEditRegisteredMode = draftMode === 'edit_registered'
    const isSettleMode = draftMode === 'settle'


    const committed = isSettleMode
      ? await commitReviewBatchDraftSettle({
          supabase: service,
          draft,
          orgId: session.organization_id,
          userId: claimsData.claims.sub,
          phone: session.phone,
        })
      : isEditRegisteredMode
      ? await commitReviewBatchDraftEditRegistered({
          supabase: service,
          draft,
          orgId: session.organization_id,
          userId: claimsData.claims.sub,
          phone: session.phone,
        })
      : isRecategorizeMode
      ? await commitReviewBatchDraftRecategorize({
          supabase: service,
          draft,
          orgId: session.organization_id,
          userId: claimsData.claims.sub,
          phone: session.phone,
        })
      : isCancelMode
      ? await commitReviewBatchDraftCancel({
          supabase: service,
          draft,
          orgId: session.organization_id,
          userId: claimsData.claims.sub,
          phone: session.phone,
        })
      : await commitReviewBatchDraft({
          supabase: service,
          draft,
          orgId: session.organization_id,
          userId: claimsData.claims.sub,
          orgType: org.type,
          isOrgOwner: org.created_by === claimsData.claims.sub,
          phone: session.phone,
          rawMessage: draft.items.map((item) => item.source_excerpt).filter(Boolean).join('\n') || null,
        })

    if (!committed.ok) {
      console.error('[whatsapp-review-session] resolve failed before finalization', {
        sessionId: session.session_id,
        organizationId: session.organization_id,
        userId: claimsData.claims.sub,
        tokenHashPreview,
        mode: isSettleMode ? 'settle' : isEditRegisteredMode ? 'edit_registered' : isRecategorizeMode ? 'recategorize' : (isCancelMode ? 'cancel' : 'register'),
        errorCode: (committed as any).error_code ?? 'commit_failed',
        error: (committed as any).error || committed.reply || 'commit_failed',
      })
      const errorCode = ((committed as any).error_code ?? 'commit_failed') as ErrorCode
      return fail(errorCode, committed.reply || 'Não foi possível concluir a revisão com segurança.', 'retry')
    }

    const { error: finalizeError } = await finalizeSession('resolved')
    if (finalizeError) {
      console.error('[whatsapp-review-session] finalize failed after successful commit', {
        sessionId: session.session_id,
        organizationId: session.organization_id,
        userId: claimsData.claims.sub,
        error: finalizeError.message,
      })
      return fail('internal_error', 'Os lançamentos foram preparados, mas a revisão não pôde ser finalizada agora.', 'retry')
    }

    console.info('[whatsapp-review-session] resolve completed', {
      sessionId: session.session_id,
      organizationId: session.organization_id,
      userId: claimsData.claims.sub,
      tokenHashPreview,
      ...summarizeCommit(committed),
      itemResults: Array.isArray((committed as any)?.itemResults) ? (committed as any).itemResults : [],
    })

    return ok({ status: 'resolved', committed })
  } catch (error) {
    console.error('[whatsapp-review-session] unexpected error', {
      error: error instanceof Error ? error.message : 'unknown_error',
    })
    return fail('internal_error', error instanceof Error ? error.message : 'Erro interno inesperado.', 'retry')
  }
})