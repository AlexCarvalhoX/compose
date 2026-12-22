// Bancada de provas — casos reais contra a IA de VERDADE.
//
// O Plano Mestre exige provar todo movimento do caminho do turno contra o
// gateway real, com o envelope real da organização e a mídia original, ANTES de
// publicar. O script `scripts/turn-replay-corpus.ts bench` faz isso, mas precisa
// da service role key, que não existe fora das funções na Lovable Cloud. Então
// a bancada mora aqui dentro, onde a chave, o storage e o pipeline existem.
//
// INVARIANTE — OBSERVAÇÃO PURA: nunca commita, nunca chama
// `commit_whatsapp_financial_turn`, nunca escreve em contas_pagar/contas_receber
// e nunca envia WhatsApp. Só chama `resolveTurn` e grava o que voltou.
//
// deno-lint-ignore-file no-explicit-any
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { resolveTurn } from './pipeline/turnResolver.ts'
import { buildContextEnvelope } from './pipeline/contextEnvelope.ts'
import { getAiApiKey } from '../_shared/aiProvider.ts'
import { captureCaseIfNeeded } from './observability/caseCapture.ts'
import { downloadMediaViaEvolutionAPI } from '../_shared/whatsapp/evolutionMedia.ts'

/** Partes VOLÁTEIS do envelope que pertencem à conversa capturada. */
export const BENCH_CONVERSATION_KEYS = [
  'last_entry', 'recent_entries', 'recent_dialog', 'recent_bot_lines', 'turn_memory', 'pending_menu', 'agenda',
] as const

/** Dia BRT da captura do caso — relógio congelado da bancada. */
export function benchDayBRT(createdAt: string | null | undefined): string | null {
  const t = Date.parse(String(createdAt ?? ''))
  if (!Number.isFinite(t)) return null
  return new Date(t - 3 * 3600_000).toISOString().slice(0, 10)
}

/** Caminho pontilhado dentro do plano devolvido pela IA. */
function pick(obj: any, path: string): unknown {
  return path.split('.').reduce<any>((acc, key) => {
    if (acc == null) return undefined
    if (Array.isArray(acc) && /^\d+$/.test(key)) return acc[Number(key)]
    return acc[key]
  }, obj)
}

/**
 * Expectativa é FATO, não semântica: cada chave é um caminho no plano e o valor
 * é o que precisa estar lá. `"__absent__"` prova ausência — é assim que "não
 * inventou valor" vira prova verificável.
 */
export function diffPayload(plan: any, expected: Record<string, unknown>): any[] {
  const out: any[] = []
  for (const [path, want] of Object.entries(expected ?? {})) {
    const got = pick(plan, path)
    if (want === '__absent__') {
      if (got !== undefined && got !== null && got !== '') {
        out.push({ path, expected: 'ausente', actual: got })
      }
      continue
    }
    if (want === '__present__') {
      if (got === undefined || got === null || got === '') out.push({ path, expected: 'presente', actual: null })
      continue
    }
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(',', '.')
    const same = Number.isFinite(Number(norm(want))) && Number.isFinite(Number(norm(got)))
      ? Number(norm(got)) === Number(norm(want))
      : norm(got) === norm(want)
    if (!same) out.push({ path, expected: want, actual: got ?? null })
  }
  return out
}

export function hasCuratedExpectation(expected: any): boolean {
  return !!expected && (
    !!String(expected.expected_action ?? '').trim()
    || Object.keys(expected.expected_payload ?? {}).length > 0
  )
}

async function mediaDataUri(admin: any, path: string, mime: string | null): Promise<string | null> {
  const { data, error } = await admin.storage.from('wa-cases').download(path)
  if (error || !data) return null
  const bytes = new Uint8Array(await data.arrayBuffer())
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return `data:${mime ?? 'application/octet-stream'};base64,${btoa(binary)}`
}

/**
 * Roda um LOTE da bancada. O tempo de parede da função não comporta a baseline
 * inteira, então a rodada é retomável: o chamador repete com o mesmo `run_id`
 * até `remaining` chegar a zero.
 */
export async function handleBench(req: Request, corsHeaders: Record<string, string>): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_PUBLISHABLE_KEY')!
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })

  // Fail-closed: sem JWT não roda; sem sys_admin também não.
  const authHeader = req.headers.get('Authorization') || ''
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : ''
  if (!bearer) return json({ error: 'unauthorized' }, 401)
  if (bearer !== serviceKey) {
    const userClient = createClient(supabaseUrl, anonKey)
    const { data: userData } = await userClient.auth.getUser(bearer)
    if (!userData?.user) return json({ error: 'unauthorized' }, 401)
    const { data: isAdmin } = await admin.rpc('has_role', {
      _user_id: userData.user.id,
      _role: 'sys_admin',
    })
    if (!isAdmin) return json({ error: 'forbidden' }, 403)
  }

  if (!getAiApiKey()) return json({ error: 'missing_api_key' }, 500)

  let body: any = {}
  try {
    body = await req.json()
  } catch { /* defaults */ }

  // Archive existing evidence without replay, financial writes or messages.
  // The original media/envelope cannot be reconstructed from an expired URL.
  if (Array.isArray(body.capture_trace_ids)) {
    const ids = body.capture_trace_ids.filter((id: unknown) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id as string)).slice(0, 10)
    const { data: artifacts, error } = await admin.from('whatsapp_turn_artifacts')
      .select('trace_id,organization_id,phone,source,raw_text,transcript,extracted,tokens_in,tokens_out,created_at,inbound_message_id')
      .in('trace_id', ids)
    if (error) return json({ ok: false, code: 'capture_read_failed' })
    const { data: existing } = await admin.from('wa_case_library').select('trace_id,media_path').in('trace_id', ids)
    const existingIds = new Set((existing ?? []).map((c: any) => c.trace_id))
    for (const a of artifacts ?? []) {
      let recoveredMedia: string | null = null
      const hasMedia = existing?.find((c: any) => c.trace_id === a.trace_id)?.media_path
      if (!hasMedia && a.inbound_message_id && a.source !== 'text') {
        const { data: original } = await admin.from('message_queue').select('raw_payload,instance_name')
          .eq('message_id', a.inbound_message_id).limit(1).maybeSingle()
        const key = original?.raw_payload?.key || original?.raw_payload?.data?.key
        if (key?.id && original?.instance_name) {
          const media = await downloadMediaViaEvolutionAPI(key, original.instance_name)
          if (media) {
            recoveredMedia = media
            const match = /^data:([^;,]+);base64,(.+)$/s.exec(media)
            if (match) {
              const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0))
              if (bytes.length <= 8 * 1024 * 1024 && existingIds.has(a.trace_id)) {
                const path = `${a.source}/${a.trace_id}-original.bin`
                const { error: uploadError } = await admin.storage.from('wa-cases').upload(path, bytes, { contentType: match[1], upsert: true })
                if (!uploadError) await admin.from('wa_case_library').update({
                  media_path: path, media_mime: match[1], updated_at: new Date(Date.now()).toISOString(),
                  notes: 'Mídia original recuperada. A completude do contexto histórico deve ser conferida antes de considerar a reprodução fiel.',
                }).eq('trace_id', a.trace_id)
              }
            }
          }
        }
      }
      if (existingIds.has(a.trace_id)) continue
      await captureCaseIfNeeded({
        supabase: admin, trace_id: a.trace_id, organization_id: a.organization_id, phone: a.phone,
        source: a.source === 'image' ? 'image' : a.source === 'audio' ? 'audio' : 'text',
        raw_message: a.raw_text, transcript: a.transcript, media_data_uri: recoveredMedia, envelope: {}, plan: a.extracted?.plan,
        action: a.extracted?.plan?.action ?? null, final_status: 'success', final_stage: 'archived_audit_evidence',
        latency_ms: 0, tokens_in: a.tokens_in, tokens_out: a.tokens_out, collect_session: true,
        axia_reply: a.extracted?.committer?.reply ?? null,
      })
      await admin.from('wa_case_library').update({
        created_at: a.created_at, updated_at: new Date(Date.now()).toISOString(),
        notes: recoveredMedia
          ? 'Mídia original recuperada; envelope da conversa original ainda não preservado. Não comprova sozinho uma reprodução fiel.'
          : 'Evidência arquivada do artefato original; mídia original e envelope da conversa não disponíveis. Não comprova replay multimodal.',
      }).eq('trace_id', a.trace_id)
    }
    const { data: archived, error: archiveError } = await admin.from('wa_case_library')
      .select('id,trace_id,media_path').in('trace_id', ids)
    return json({ ok: !archiveError, archived: archived ?? [], replay_ready: false })
  }

  // Onda 2, Passo B: a bancada é o ÚNICO chamador que pode pedir as
  // descrições enxutas. Rodada de experimento não muda o ciclo de vida do caso
  // (um corte ruim não pode marcar o acervo como regressão).
  const toolsVariant: 'current' | 'lean' = body.tools_variant === 'lean' ? 'lean' : 'current'
  const label: string = body.label ?? `bancada ${new Date().toISOString().slice(0, 16)}`
  const limit: number = Math.min(Number(body.limit ?? 3), 10)
  const caseIds: string[] | null = Array.isArray(body.case_ids) && body.case_ids.length
    ? body.case_ids
    : null
  const statuses: string[] = Array.isArray(body.statuses) && body.statuses.length
    ? body.statuses
    : ['esperado', 'regressao', 'novo']

  let query = admin
    .from('wa_case_library')
    .select('id, created_at, organization_id, family, source, message, transcript, media_path, media_mime, envelope, turn_inputs, wa_case_expectations(expected_action, expected_payload)')
    .order('created_at', { ascending: true })
    .limit(300)
  query = caseIds ? query.in('id', caseIds) : query.in('status', statuses)
  const { data: cases, error: casesErr } = await query
  if (casesErr) return json({ error: casesErr.message }, 500)
  if (!cases?.length) return json({ error: 'acervo_vazio' }, 200)

  let runId: string | null = body.run_id ?? null
  if (!runId) {
    const { data: run, error: runErr } = await admin
      .from('wa_case_runs')
      .insert({ label, total: cases.length, mode: 'bench', notes: toolsVariant === 'lean' ? `[tools_variant=lean] ${body.notes ?? ''}`.trim() : body.notes ?? null })
      .select('id')
      .single()
    if (runErr) return json({ error: runErr.message }, 500)
    runId = run.id
  }

  const { data: done } = await admin
    .from('wa_case_run_results')
    .select('case_id')
    .eq('run_id', runId)
  const alreadyDone = new Set((done ?? []).map((r: any) => r.case_id))
  const pending = cases.filter((c: any) => !alreadyDone.has(c.id))
  const batch = pending.slice(0, limit)

  const results: any[] = []
  for (const item of batch) {
    // PostgREST devolve OBJETO quando a relação é 1-para-1 (constraint única
    // em case_id) e ARRAY quando não é. Ler só o índice 0 silenciava toda a
    // expectativa e a rodada saía verde sem ter checado nada.
    const rawExpected = item.wa_case_expectations
    const expected = (Array.isArray(rawExpected) ? rawExpected[0] : rawExpected) ?? null
    const curated = hasCuratedExpectation(expected)
    const startedAt = Date.now()
    try {
      const replayInputs = Array.isArray(item.turn_inputs) && item.turn_inputs.length
        ? [...item.turn_inputs].sort((a: any, b: any) => Number(a.seq) - Number(b.seq))
        : []
      const replayMedia = replayInputs.filter((entry: any) => !!entry.media_path)
      const mediaUris = (await Promise.all(replayMedia.map((entry: any) =>
        mediaDataUri(admin, entry.media_path, entry.media_mime)
      ))).filter((value): value is string => !!value)
      const uri = mediaUris[0]
        ?? (item.media_path ? await mediaDataUri(admin, item.media_path, item.media_mime) : null)
      if (item.source !== 'text' && !uri) {
        results.push({ run_id: runId, case_id: item.id, matched: false, actual_payload: {}, diff: [], error: 'midia_ausente' })
        continue
      }
      // Envelope de PRODUÇÃO — mesmo builder do pipeline, organização real.
      const hasRecentSnapshot = !!(item.envelope && 'recent_entries' in item.envelope)
      const envelope = await buildContextEnvelope({
        supabase: admin,
        phone: 'bench',
        organization_id: item.organization_id,
        workspaces: Array.isArray(item.envelope?.workspaces) && item.envelope.workspaces.length > 0
          ? item.envelope.workspaces
          : undefined,
        asOfIso: !hasRecentSnapshot && item.created_at ? String(item.created_at) : undefined,
      })
      if (item.envelope?.quoted_media) envelope.quoted_media = item.envelope.quoted_media
      if (item.envelope?.quoted_target) envelope.quoted_target = item.envelope.quoted_target
      delete envelope.recent_media
      // CONTEXTO DA CONVERSA ORIGINAL: o que a pessoa via quando falou. O
      // builder acima traz o catálogo vivo, mas o último lançamento, o diálogo
      // e o menu de HOJE são outra conversa — "E a parcela é 3 x 64.80" sem o
      // Chogan recém-lançado vira lançamento novo por fidelidade, não por erro.
      for (const key of BENCH_CONVERSATION_KEYS) {
        if (item.envelope && key in item.envelope) (envelope as any)[key] = item.envelope[key]
      }
      const capturedAtMs = Date.parse(String(item.created_at ?? ''))
      if (Number.isFinite(capturedAtMs)) envelope.bench_now_ms = capturedAtMs
      const res: any = await resolveTurn({
        toolsVariant,
        envelope,
        rawMessage: item.message ?? '',
        messageType: (item.source === 'audio' || item.source === 'image' ? item.source : 'text'),
        mediaDataUri: uri,
        mediaDataUris: mediaUris.length ? mediaUris : null,
        mediaInputs: replayMedia.map((entry: any, index: number) => ({
          seq: Number(entry.seq) || index + 1,
          message_id: String(entry.message_id ?? `media-${index + 1}`),
        })),
        // Mesma relação explícita da produção (index.ts): texto em mensagem
        // separada da imagem chega como fato próprio, não como legenda.
        ...(() => {
          const mediaTi = replayInputs.find((ti: any) => ti?.kind === 'image' || ti?.kind === 'document')
          const textTis = replayInputs.filter((ti: any) => ti?.kind === 'text' && String(ti?.text ?? '').trim())
          return item.source === 'image' && mediaTi && textTis.length
            ? {
              separateTexts: textTis.map((ti: any) => ({ seq: Number(ti.seq), text: String(ti.text).trim() })),
              originalCaption: String(mediaTi.text ?? '').trim(),
            }
            : {}
        })(),
        supabase: admin,
        phone: null,
        benchToday: benchDayBRT(item.created_at),
      })
      const plan = res?.plan ?? null
      const action = plan?.action ?? null
      const diff = [
        ...(expected?.expected_action && action !== expected.expected_action
          ? [{ path: 'action', expected: expected.expected_action, actual: action }]
          : []),
        ...diffPayload(plan, expected?.expected_payload ?? {}),
      ]
      results.push({
        run_id: runId,
        case_id: item.id,
        matched: curated && !!res?.ok && diff.length === 0,
        actual_action: action,
        actual_payload: plan ?? {},
        diff,
        // O resolver devolve o consumo no topo (não existe `usage`).
        tokens_in: res?.tokens_in ?? null,
        tokens_out: res?.tokens_out ?? null,
        tokens_in_cached: res?.tokens_in_cached ?? 0,
        latency_ms: Date.now() - startedAt,
        error: res?.ok
          ? (curated ? null : 'sem_expectativa_curada')
          : String(res?.error ?? 'resolver_falhou').slice(0, 300),
      })
    } catch (error) {
      results.push({
        run_id: runId,
        case_id: item.id,
        matched: false,
        actual_payload: {},
        diff: [],
        error: String((error as Error)?.message ?? error).slice(0, 300),
        latency_ms: Date.now() - startedAt,
      })
    }
  }

  if (results.length) {
    const { error: insErr } = await admin.from('wa_case_run_results').insert(results)
    if (insErr) return json({ error: insErr.message, run_id: runId }, 500)
  }

  // CICLO DE VIDA DO CASO: quem tem expectativa curada e passou vira `esperado`;
  // quem tem expectativa e divergiu vira `regressao` — a lista em /admin/casos
  // mostra sozinha o que quebrou, sem serviço novo e sem cron.
  for (const r of toolsVariant === 'lean' ? [] : results) {
    const source = batch.find((c: any) => c.id === r.case_id)
    const rawExp = source?.wa_case_expectations
    const exp = (Array.isArray(rawExp) ? rawExp[0] : rawExp) ?? null
    if (!exp || (!exp.expected_action && !Object.keys(exp.expected_payload ?? {}).length)) continue
    await admin
      .from('wa_case_library')
      .update({ status: r.matched ? 'esperado' : 'regressao' })
      .eq('id', r.case_id)
  }


  // Contadores da rodada = soma do que existe no banco, nunca acumulador em memória.
  const { data: all } = await admin
    .from('wa_case_run_results')
    .select('matched, error, tokens_in, tokens_out, tokens_in_cached')
    .eq('run_id', runId)
  const matched = (all ?? []).filter((r: any) => r.matched).length
  const failed = (all ?? []).filter((r: any) => !r.matched && r.error).length
  const diverged = (all ?? []).length - matched - failed
  const remaining = pending.length - batch.length
  await admin.from('wa_case_runs').update({
    total: cases.length,
    matched,
    diverged,
    failed,
    tokens_in: (all ?? []).reduce((s: number, r: any) => s + (r.tokens_in ?? 0), 0),
    tokens_out: (all ?? []).reduce((s: number, r: any) => s + (r.tokens_out ?? 0), 0),
    tokens_in_cached: (all ?? []).reduce((s: number, r: any) => s + (r.tokens_in_cached ?? 0), 0),
    finished_at: remaining === 0 ? new Date().toISOString() : null,
  }).eq('id', runId)

  return json({
    run_id: runId,
    label,
    processed: results.length,
    remaining,
    matched,
    diverged,
    failed,
    batch: results.map((r) => ({
      case_id: r.case_id,
      matched: r.matched,
      action: r.actual_action ?? null,
      error: r.error ?? null,
      diff: r.diff ?? [],
    })),
  })
}
