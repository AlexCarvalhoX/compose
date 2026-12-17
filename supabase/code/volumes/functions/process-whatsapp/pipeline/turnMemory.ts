/**
 * turnMemory — a memória curta do WhatsApp.
 *
 * Existe por UM motivo principal: alimentar o modelo. Edição é a intenção mais
 * aberta que existe ("é em 5x", "na verdade foi no Nubank", "volta como
 * estava") e é justamente onde a IA vinha sendo servida com o prato mais
 * vazio — sem a leitura do turno anterior, sem o estado do alvo e sem saber o
 * que já tinha sido alterado.
 *
 * Aqui NÃO se interpreta linguagem. Este módulo guarda fato: o que foi dito, o
 * que foi gravado, como o lançamento estava antes e como ficou depois. Quem
 * decide o que fazer com isso é sempre o modelo.
 *
 * Segundo motivo: auditoria. Todo turno grava, inclusive os que falham — foi a
 * ausência disso que fez a transcrição do áudio "esse lançamento é em 5x"
 * desaparecer sem rastro.
 */

export type TurnMemorySource = 'text' | 'audio' | 'image'

export interface TurnMemoryRow {
  id: string
  trace_id: string | null
  phone: string
  source: TurnMemorySource
  transcript: string | null
  raw_text: string | null
  media_url: string | null
  action: string | null
  stop_reason: string | null
  entry_refs: string[]
  before_state: Record<string, unknown> | null
  after_state: Record<string, unknown> | null
  undone_at: string | null
  created_at: string
}

/** Colunas do lançamento que importam para "antes e depois". */
const SNAPSHOT_FIELDS = [
  'id',
  // Org da linha: com 2+ espaços o "desfaz isso" precisa saber EM QUE espaço
  // o alvo está (Move I.16, Etapa B). changesFromSnapshot tem whitelist —
  // organization_id NUNCA vira campo editável.
  'organization_id',
  'descricao',
  'valor',
  'categoria',
  'subcategoria',
  'status',
  'data_vencimento',
  'data_compra',
  'observacoes',
  'credit_card_id',
  'billing_month',
  'parcela_atual',
  'total_parcelas',
  'recurrence_group_id',
] as const

export function snapshotEntry(
  row: Record<string, unknown> | null | undefined,
  table?: 'contas_pagar' | 'contas_receber' | null,
): Record<string, unknown> | null {
  if (!row || typeof row !== 'object') return null
  const out: Record<string, unknown> = {}
  for (const key of SNAPSHOT_FIELDS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  if (table) out.__table = table
  return Object.keys(out).length ? out : null
}

/**
 * Grava a memória do turno. NUNCA lança: memória quebrada não pode derrubar
 * conversa — mas a ausência dela é registrada no log para não passar batido.
 */
export async function recordTurnMemory(args: {
  supabase: any
  trace_id: string
  organization_id: string
  user_id?: string | null
  phone: string
  source: TurnMemorySource
  transcript?: string | null
  raw_text?: string | null
  media_url?: string | null
  plan?: unknown
  action?: string | null
  stop_reason?: string | null
  entry_refs?: string[]
  before_state?: Record<string, unknown> | null
  after_state?: Record<string, unknown> | null
}): Promise<void> {
  try {
    // O erro do PostgREST volta no corpo, não como exceção: sem ler `{ error }`
    // a memória sumia em silêncio (20/08/2026, `whatsapp_turn_memory` zerada —
    // o índice único parcial não servia de alvo pro ON CONFLICT).
    const { error } = await args.supabase.from('whatsapp_turn_memory').upsert({
      trace_id: args.trace_id,
      organization_id: args.organization_id,
      user_id: args.user_id ?? null,
      phone: args.phone,
      source: args.source,
      transcript: args.transcript ?? null,
      raw_text: args.raw_text ?? null,
      media_url: args.media_url ?? null,
      plan: args.plan ?? null,
      action: args.action ?? null,
      stop_reason: args.stop_reason ?? null,
      entry_refs: args.entry_refs ?? [],
      before_state: args.before_state ?? null,
      after_state: args.after_state ?? null,
    }, { onConflict: 'trace_id' })
    if (error) {
      console.error('[turn_memory_persist_failed]', JSON.stringify({
        trace_id: args.trace_id,
        code: (error as any)?.code ?? null,
        message: (error as any)?.message ?? String(error),
      }))
    }
  } catch (e) {
    console.error('[turn_memory_persist_failed]', String((e as Error)?.message ?? e))
  }

}

/** Últimos turnos desta conversa. Ordem: mais recente primeiro. */
export async function loadTurnMemory(args: {
  supabase: any
  organization_id: string
  phone: string
  limit?: number
}): Promise<TurnMemoryRow[]> {
  try {
    const { data } = await args.supabase
      .from('whatsapp_turn_memory')
      .select('id, trace_id, phone, source, transcript, raw_text, media_url, action, stop_reason, entry_refs, before_state, after_state, undone_at, created_at')
      .eq('organization_id', args.organization_id)
      .eq('phone', args.phone)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(args.limit ?? 4)
    return (data ?? []).map((row: any) => ({
      ...row,
      entry_refs: Array.isArray(row?.entry_refs) ? row.entry_refs.map(String) : [],
    })) as TurnMemoryRow[]
  } catch (e) {
    console.warn('[turn_memory_load_failed]', String((e as Error)?.message ?? e))
    return []
  }
}

function brl(value: unknown): string {
  const n = Number(value)
  return Number.isFinite(n)
    ? n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
    : '—'
}

function describeSnapshot(state: Record<string, unknown> | null): string {
  if (!state) return '—'
  const parts = [
    String(state.descricao ?? 'Lançamento'),
    brl(state.valor),
  ]
  const parcelas = Number(state.total_parcelas ?? 0)
  parts.push(parcelas > 1 ? `${parcelas}x` : 'à vista')
  const taxonomy = [state.categoria, state.subcategoria].filter(Boolean).join(' › ')
  if (taxonomy) parts.push(taxonomy)
  if (state.status) parts.push(String(state.status))
  return parts.join(' · ')
}

/**
 * Bloco `<MEMORIA_DO_TURNO>` — o combustível da edição.
 *
 * Traz a leitura literal dos turnos anteriores (não o recibo), o que foi
 * gravado e, quando houve alteração, o antes e o depois. É isso que permite ao
 * modelo entender "volta como estava", "muda de novo" ou "na verdade era o
 * outro" sem que o código precise adivinhar nada.
 */
export function renderTurnMemoryBlock(memories: TurnMemoryRow[]): string {
  const usable = memories.filter((m) => m.transcript || m.raw_text || m.before_state)
  if (usable.length === 0) return ''

  const lines: string[] = []
  for (const m of usable.slice(0, 3)) {
    const when = m.created_at ? new Date(m.created_at).toISOString().slice(11, 16) : '—'
    const said = String(m.transcript ?? m.raw_text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)
    lines.push(`- [${when} UTC · ${m.source}] disse: "${said || '(sem texto)'}"`)
    if (m.action) lines.push(`  ação: ${m.action}${m.stop_reason ? ` (parou em: ${m.stop_reason})` : ''}`)
    if (m.before_state || m.after_state) {
      lines.push(`  antes: ${describeSnapshot(m.before_state)}`)
      lines.push(`  depois: ${describeSnapshot(m.after_state)}${m.undone_at ? ' (já desfeito)' : ''}`)
    }
  }

  return [
    '<MEMORIA_DO_TURNO ordem="mais recente primeiro">',
    ...lines,
    '</MEMORIA_DO_TURNO>',
    'Esta é a conversa real, não um resumo. Use-a para entender correções curtas ("é em 5x", "na verdade foi no Nubank", "muda de novo") e para saber a qual lançamento elas se referem.',
    'Pedido de reverter ("desfaz", "volta como estava", "não era isso, deixa como tava") é action "desfazer" — o sistema restaura o estado "antes" registrado aqui. Nunca trate desfazer como lançamento novo.',
  ].join('\n')
}

/**
 * Última alteração reversível desta conversa.
 * Opcionalmente restrita a um lançamento específico.
 */
export function findUndoCandidate(
  memories: TurnMemoryRow[],
  entryId?: string | null,
): TurnMemoryRow | null {
  for (const m of memories) {
    if (m.undone_at) continue
    if (!m.before_state) continue
    if (entryId && !m.entry_refs.includes(entryId) && String(m.before_state.id ?? '') !== entryId) continue
    return m
  }
  return null
}

/**
 * Traduz o snapshot "antes" no conjunto de mudanças que a RPC de commit
 * entende. Só campos presentes no snapshot entram — o resto fica como está.
 */
export function changesFromSnapshot(state: Record<string, unknown>): Record<string, unknown> {
  const changes: Record<string, unknown> = {}
  if (state.descricao) changes.description = String(state.descricao)
  if (state.valor !== undefined && state.valor !== null) changes.amount = Number(state.valor)
  if (state.categoria) changes.category = String(state.categoria)
  if (state.subcategoria) changes.subcategory = String(state.subcategoria)
  if (state.data_vencimento) changes.due_date = String(state.data_vencimento)
  if (state.status) changes.status = String(state.status)
  changes.observation = state.observacoes ? String(state.observacoes) : ''
  changes.credit_card_id = state.credit_card_id ? String(state.credit_card_id) : ''
  const parcelas = Number(state.total_parcelas ?? 0)
  changes.installments = parcelas > 1 ? parcelas : 1
  return changes
}

export function describeUndo(state: Record<string, unknown> | null): string {
  return describeSnapshot(state)
}
