import { applyBurstInvoiceMonth } from './invoiceLine.ts'
import { decideTransactionStatus, loadMembershipDecision, type MembershipDecision } from '../../_shared/transactionStatus.ts'
import { loadMemberScope, MEMBER_SCOPE_DELETE_NOTICE } from '../../_shared/whatsapp/memberScope.ts'
import { claimNotice } from '../../_shared/whatsapp/noticeMemory.ts'
/**
 * TurnCommitter — persistência soberana do TurnPlan.
 *
 * Não interpreta, não classifica e não chama IA. Recebe o contrato completo do
 * turnResolver, expande parcelas e entrega tudo a uma única transação SQL.
 */
import { fetchAllRows } from '../../_shared/fetchAllRows.ts'
import type { ContextEnvelope } from './contextEnvelope.ts'
import { genericCatalogPair, type TurnItem, type TurnPlan } from './turnResolver.ts'
import { payableAmount, planIsSafeToExecute } from './turnExecutor.ts'
import { resolveCardDueDate } from '../../_shared/cardDueDate.ts'
import { billingMonthLabel, planCardLink, type CardLinkPlanRow } from '../../_shared/cardLinkPatch.ts'
import { todayBRT } from '../../_shared/dateUtils.ts'
import { renderBatchAutoRegistered, spaceReceiptLabel } from './render.ts'
import { buildCardQuestion, persistCardQuestion } from './cardQuestion.ts'
import { resolveWorkspaceOrgId, workspaceTypeOf, workspaceNameOf } from './workspaceRouting.ts'
import { resolveWaStatus } from '../../_shared/whatsapp/waStatusResolution.ts'
import { humanizeTaxonomyLabel } from '../../_shared/whatsapp/textPolish.ts'
import { parseModelNumber } from '../../_shared/whatsapp/modelNumber.ts'
import { isNeutralTitle } from '../../_shared/whatsapp/neutralTitle.ts'
import { formatEntryDateStatus } from '../../_shared/whatsapp/registrationReceipt.ts'
import { editAlreadyAppliedNotice } from '../../_shared/whatsapp/failureNotice.ts'
import { snapshotBatch } from './turnMemory.ts'



/**
 * Diff humano do que a edição mudou (antes → depois).
 *
 * Recibo de edição sem diff empurra o usuário pro app pra descobrir o que
 * mudou. Só campos que o usuário reconhece; nada de coluna técnica.
 */
const EDIT_DIFF_FIELDS: Array<{ key: string; label: string; kind: 'money' | 'text' | 'date' | 'card' | 'plain' }> = [
  { key: 'descricao', label: '✏️ Título', kind: 'text' },
  { key: 'valor', label: '💰 Valor', kind: 'money' },
  { key: 'categoria', label: '📂 Categoria', kind: 'text' },
  { key: 'subcategoria', label: '📂 Subcategoria', kind: 'text' },
  { key: 'observacoes', label: '📝 Observação', kind: 'plain' },
  { key: 'credit_card_id', label: '💳 Cartão', kind: 'card' },
  { key: 'total_parcelas', label: '🔢 Parcelas', kind: 'plain' },
  { key: 'data_compra', label: '🗓️ Compra', kind: 'date' },
  { key: 'data_vencimento', label: '📅 Vencimento', kind: 'date' },
  { key: 'status', label: '🔖 Status', kind: 'text' },
]

function showDate(value: unknown): string {
  const [y, m, d] = String(value).slice(0, 10).split('-')
  return y && m && d ? `${d}/${m}` : String(value)
}

export function editDiffLines(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  cardNames?: Map<string, string>,
  opts?: {
    categoryLabels?: Record<string, string>
    subcategoryLabels?: Record<string, string>
  },
): string[] {
  if (!before || !after) return []
  const show = (value: unknown, kind: 'money' | 'text' | 'date' | 'card' | 'plain'): string => {
    if (value === null || value === undefined || value === '') return '—'
    if (kind === 'money') return formatBrl(Number(value))
    if (kind === 'date') return showDate(value)
    if (kind === 'card') return cardNames?.get(String(value)) ?? 'cartão'
    if (kind === 'plain') return String(value)
    return humanizeTaxonomyLabel(String(value))
  }
  const showCat = (catSlug: unknown): string => {
    const slug = String(catSlug ?? '').trim()
    if (!slug) return '—'
    return opts?.categoryLabels?.[slug] ?? humanizeTaxonomyLabel(slug)
  }
  const showSub = (catSlug: unknown, subSlug: unknown): string => {
    const sub = String(subSlug ?? '').trim()
    if (!sub) return '—'
    const cat = String(catSlug ?? '').trim()
    return opts?.subcategoryLabels?.[`${cat}:${sub}`] ?? humanizeTaxonomyLabel(sub)
  }
  const lines: string[] = []
  const cardLinked = !!after.credit_card_id
    && String(before.credit_card_id ?? '') !== String(after.credit_card_id ?? '')
  for (const field of EDIT_DIFF_FIELDS) {
    if (!(field.key in after)) continue
    const from = before[field.key] ?? null
    const to = after[field.key] ?? null
    const same = field.kind === 'money'
      ? Math.abs(Number(from ?? 0) - Number(to ?? 0)) < 0.005
      : String(from ?? '') === String(to ?? '')
    if (same) continue
    // Cartão ligado: fatura, vencimento e situação são consequência do cartão,
    // não três mudanças separadas. A linha do cartão já diz a fatura e o
    // rodapé já diz o vencimento.
    if (cardLinked && ['data_compra', 'data_vencimento', 'status'].includes(field.key)) continue
    if (field.key === 'credit_card_id' && cardLinked) {
      const month = billingMonthLabel(after.billing_month)
      lines.push(`${field.label}: ${show(from, field.kind)} → *${show(to, field.kind)}*${month ? ` · fatura de ${month}` : ''}`)
      continue
    }
    if (field.key === 'descricao' && isNeutralTitle(String(from ?? ''))) {
      lines.push(`${field.label}: *${String(to ?? '').trim() || '—'}*`)
      continue
    }
    if (field.key === 'descricao') {
      lines.push(`${field.label}: ${String(from ?? '—')} → *${String(to ?? '—')}*`)
      continue
    }
    if (field.key === 'categoria') {
      lines.push(`${field.label}: ${showCat(from)} → *${showCat(to)}*`)
      continue
    }
    if (field.key === 'subcategoria') {
      lines.push(`${field.label}: ${showSub(before.categoria, from)} → *${showSub(after.categoria, to)}*`)
      continue
    }
    lines.push(`${field.label}: ${show(from, field.kind)} → *${show(to, field.kind)}*`)
  }
  return lines
}

/** Rodapé do recibo: o que continua valendo naquele lançamento. */
export function currentStateLine(
  row: Record<string, unknown> | null,
  opts?: {
    table?: 'contas_pagar' | 'contas_receber' | null
    categoryLabels?: Record<string, string>
    subcategoryLabels?: Record<string, string>
  },
): string | null {
  if (!row) return null
  const parts: string[] = []
  const catSlug = row.categoria ? String(row.categoria).trim() : ''
  const subSlug = row.subcategoria ? String(row.subcategoria).trim() : ''
  const categoria = catSlug ? (opts?.categoryLabels?.[catSlug] ?? humanizeTaxonomyLabel(catSlug)) : null
  const subcategoria = subSlug
    ? (opts?.subcategoryLabels?.[`${catSlug}:${subSlug}`] ?? humanizeTaxonomyLabel(subSlug))
    : null
  if (categoria) parts.push(`📂 ${subcategoria ? `${categoria} › ${subcategoria}` : categoria}`)
  const isIncome = opts?.table === 'contas_receber' || String(row.status ?? '').toLowerCase() === 'recebido'
  const dateStatus = formatEntryDateStatus({
    isIncome,
    status: row.status ? String(row.status) : null,
    dueDate: row.data_vencimento ? String(row.data_vencimento) : null,
    paymentDate: isIncome
      ? (row.data_recebimento ? String(row.data_recebimento) : null)
      : (row.data_pagamento ? String(row.data_pagamento) : null),
    purchaseDate: row.data_compra ? String(row.data_compra) : null,
    hasCard: Boolean(row.credit_card_id),
  })
  if (dateStatus) parts.push(dateStatus)
  return parts.length ? parts.join(' · ') : null
}


export interface TurnCommitInput {
  supabase: any
  organization_id: string
  user_id: string
  phone: string
  raw_message: string
  inbound_message_id?: string | null
  /** Rajada: identidade de cada mídia da janela (`seq` → `message_id`). */
  media_inputs?: Array<{ seq: number; message_id: string }> | null
  media_type?: 'text' | 'audio' | 'image' | null
  media_url?: string | null
  organization_type?: string | null
  /** 2+ memberships ativas — habilita o rótulo "na empresa" no recibo. */
  has_multiple_spaces?: boolean
  /**
   * Espaços do usuário (Move I.16, Etapa B — ativo): `workspace_id` do item
   * vira a org REAL de gravação; sem sinal na fala o destino é o espaço
   * PESSOAL (resolveWorkspaceOrgId), nunca a org ativa da conversa.
   */
  workspaces?: Array<{ id: string; orgId: string; name: string; type: string; isDefault?: boolean }>
  is_org_owner?: boolean
}

export interface TurnCommitResult {
  ok: boolean
  reply?: string
  /** Foto de fatura em que todas as linhas já existiam: sucesso sem gravação. */
  all_invoice_duplicates?: boolean
  transaction_ids?: string[]
  ledger_ids?: string[]
  affected_ids?: string[]
  planned_rows?: number
  persisted_rows?: number
  error?: string
  /** Estado do alvo antes/depois da alteração — insumo do "desfazer". */
  before_state?: Record<string, unknown> | null
  after_state?: Record<string, unknown> | null
  target_table?: 'contas_pagar' | 'contas_receber' | null
  /**
   * Alvos (deduplicados por direção) que tiveram conflito de status no lote
   * (usuário pediu "pago", mas a preferência da org gravou "pendente").
   * Resolvido UMA única vez pelo pipeline dentro do orçamento de rodapé —
   * nunca em Promise.all por item (evita corrida no claimNotice e 6 cópias).
   */
  status_conflict_targets?: Array<{ organization_id: string; direction: 'expense' | 'income' }>
  /**
   * Itens efetivamente gravados (linha âncora de cada lançamento), com o id
   * persistido e a tabela — insumo do Magic Link de revisão em lote grande.
   */
  registered_items?: Array<{
    persisted_id: string | null
    persisted_table: 'contas_pagar' | 'contas_receber'
    /** Org REAL em que o item gravou (Move I.16, Etapa B) — memória e entry_refs. */
    org_id?: string
    type: 'expense' | 'income'
    amount_total: number
    amount_per_installment: number | null
    installments: number
    installment_current: number
    observation: string | null
    description: string
    category_display_name?: string | null
    subcategory_display_name?: string | null
    category: string | null
    subcategory: string | null
    card_name: string | null
    /**
     * Sem o id do cartão o aviso de limite de fatura é CEGO — foi por isso que
     * "⚠️ Sicoob em 91% do limite" sumiu do recibo no caminho novo.
     */
    credit_card_id: string | null
    billing_month: string | null
    due_date: string | null
    purchase_date: string | null
  }>
}

interface PersistedEntry {
  ledger_id?: string | null
  operation: 'insert' | 'update' | 'cancel'
  direction?: 'expense' | 'income'
  description?: string
  amount_total?: number
  amount_per_installment?: number
  category?: string
  subcategory?: string
  observation?: string | null
  due_date?: string
  purchase_date?: string | null
  status?: string
  credit_card_id?: string | null
  billing_month?: string | null
  installment_number?: number | null
  installment_count?: number | null
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  /** Tabela de DESTINO da operação — é ela que revela a virada de tipo. */
  target_table?: string | null
}

interface CardDetails {
  id: string
  organization_id?: string | null
  name: string
  last_four_digits: string | null
  closing_day: number | null
  due_day: number | null
}


function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1 + months, day))
  return shifted.toISOString().slice(0, 10)
}

// Pessoal/Casal: sempre aprovado. Empresa: papel e regra de aprovação da
// membership NAQUELA org (decideTransactionStatus) — nunca papel global, que
// deixava o gasto do colaborador com espaço Pessoal pular a aprovação.
function auditStatus(input: TurnCommitInput, decision: MembershipDecision | null, amount: number): 'approved' | 'pending' {
  const orgType = (input.organization_type ?? 'individual').toLowerCase()
  if (['individual', 'couple', 'family', 'personal'].includes(orgType)) return 'approved'
  return decideTransactionStatus(decision ?? { role: null, policy: null }, amount)
}

async function loadCards(input: TurnCommitInput, envelope: ContextEnvelope): Promise<Map<string, CardDetails>> {
  if (envelope.cards.length === 0) return new Map()
  const ids = envelope.cards.map((card) => card.id)
  // Move I.23: os ids já vêm do envelope, ou seja, das orgs DESTE usuário —
  // por isso não filtramos por uma org só: o cartão da empresa precisa ser
  // materializável quando o próprio cartão prova que o item é da empresa.
  const { data, error } = await input.supabase
    .from('credit_cards')
    .select('id, organization_id, name, last_four_digits, closing_day, due_day')
    .in('id', ids)
  if (error) throw new Error(`card_context_failed:${error.message}`)
  return new Map((data ?? []).map((card: CardDetails) => [card.id, card]))
}

/**
 * Cartão é escolha da IA, já conferida contra o catálogo no resolver.
 * Aqui só materializamos o id. Nunca lança: cartão ausente, ambíguo ou
 * inconsistente degrada para "sem cartão" — o lançamento sempre é gravado e o
 * render assume o que aconteceu.
 */
function resolveCard(item: TurnItem, envelope: ContextEnvelope, cards: Map<string, CardDetails>): CardDetails | null {
  if (item.direction !== 'expense') return null
  const id = item.card_id ? String(item.card_id).trim() : ''
  if (!id) return null
  if (!envelope.cards.some((card) => String(card.id) === id)) {
    console.warn('[card_id_outside_catalog]', JSON.stringify({ card_id: id }))
    return null
  }
  const card = cards.get(id)
  if (!card) {
    console.warn('[card_context_mismatch]', JSON.stringify({ card_id: id }))
    return null
  }
  return card
}

interface OrgTaxonomy {
  categories: Set<string>
  pairs: Set<string>
  categoryToSlug: Map<string, string>
  pairToSlug: Map<string, string>
}

function normalizeTaxonomyKey(raw: string): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

export function buildOrgTaxonomy(
  catsData: Array<{ slug?: string | null; nome?: string | null }> | null | undefined,
  subsData: Array<{ categoria_slug?: string | null; categoria?: string | null; slug?: string | null; nome?: string | null }> | null | undefined,
): OrgTaxonomy {
  const categories = new Set<string>()
  const categoryToSlug = new Map<string, string>()
  for (const row of catsData ?? []) {
    const slug = String(row?.slug || '').trim() || normalizeTaxonomyKey(String(row?.nome ?? ''))
    if (!slug) continue
    categories.add(slug)
    categoryToSlug.set(normalizeTaxonomyKey(slug), slug)
    if (row?.nome) categoryToSlug.set(normalizeTaxonomyKey(row.nome), slug)
  }
  const pairs = new Set<string>()
  const pairToSlug = new Map<string, string>()
  for (const row of subsData ?? []) {
    const rawCat = String(row?.categoria_slug || row?.categoria || '').trim()
    const cat = categoryToSlug.get(normalizeTaxonomyKey(rawCat)) ?? rawCat
    const subSlug = String(row?.slug || '').trim() || normalizeTaxonomyKey(String(row?.nome ?? ''))
    if (!cat || !subSlug) continue
    pairs.add(`${cat}:${subSlug}`)
    pairToSlug.set(`${cat}:${normalizeTaxonomyKey(subSlug)}`, subSlug)
    if (row?.nome) pairToSlug.set(`${cat}:${normalizeTaxonomyKey(row.nome)}`, subSlug)
  }
  return { categories, pairs, categoryToSlug, pairToSlug }
}


/**
 * Move I.23: catálogo real de um espaço que NÃO é o do envelope.
 * Só é lido quando a partição grava fora do espaço padrão. Falha de leitura
 * devolve null — sem catálogo conferido, nada é degradado (o banco continua
 * sendo a última palavra).
 */
async function loadOrgTaxonomy(supabase: any, orgId: string): Promise<OrgTaxonomy | null> {
  try {
    const [cats, subs] = await Promise.all([
      supabase.rpc('get_categories_for_org', { p_org_id: orgId }),
      supabase.rpc('get_subcategories_for_org', { p_org_id: orgId }),
    ])
    if (cats?.error || subs?.error) return null
    return buildOrgTaxonomy(cats?.data ?? [], subs?.data ?? [])
  } catch (_err) {
    return null
  }
}

/**
 * Taxonomia nunca derruba turno: L1 que não existe no espaço de destino vira a
 * nativa `outros`; L2 que não existe some (a RPC aplica a genérica de lá).
 */
export function sanitizeTaxonomy(item: Pick<TurnItem, 'category_slug' | 'subcategory_slug'>, taxonomy: OrgTaxonomy | null): { category: string | undefined; subcategory: string | null } {
  const category = item.category_slug
  const subcategory = item.subcategory_slug ?? null
  if (!category) return { category, subcategory }

  if (!taxonomy) return { category, subcategory }
  const resolvedCategory = taxonomy.categories.has(category)
    ? category
    : taxonomy.categoryToSlug.get(normalizeTaxonomyKey(category))
  if (!resolvedCategory) {
    console.info('[taxonomy_degraded_cross_org]', JSON.stringify({ from: category, to: 'outros' }))
    return { category: 'outros', subcategory: null }
  }
  if (subcategory) {
    const resolvedSub = taxonomy.pairs.has(`${resolvedCategory}:${subcategory}`)
      ? subcategory
      : taxonomy.pairToSlug.get(`${resolvedCategory}:${normalizeTaxonomyKey(subcategory)}`)
    if (!resolvedSub) {
      console.info('[taxonomy_subcategory_dropped_cross_org]', JSON.stringify({ category: resolvedCategory, subcategory }))
      return { category: resolvedCategory, subcategory: null }
    }
    return { category: resolvedCategory, subcategory: resolvedSub }
  }
  return { category: resolvedCategory, subcategory: null }
}




/**
 * Identidade do lançamento: o ID da mensagem que o PROVOU.
 *
 * Numa rajada, duas mídias descem no mesmo turno e a coalescência elege um
 * "vencedor". Gravar sempre o ID do vencedor fazia o segundo áudio nascer
 * apontando para a primeira mensagem — citar/editar caía no lançamento errado.
 * O vínculo verdadeiro já existe: `source_seq` da operação ↔ `seq` da entrada.
 */
function sourceMessageIdOf(
  item: TurnItem,
  input: { inbound_message_id?: string | null; media_inputs?: Array<{ seq: number; message_id: string }> | null },
): string | null {
  const fallback = input.inbound_message_id ?? null
  const seq = Number(item.source_seq)
  if (!Number.isFinite(seq) || seq <= 0) return fallback
  const match = (input.media_inputs ?? []).find((entry) => Number(entry.seq) === seq)
  return match?.message_id ? String(match.message_id) : fallback
}


/**
 * Gravação atômica com UMA nova tentativa quando o banco estoura o tempo
 * limite (57014). A transação foi desfeita, então repetir é seguro e não
 * chama a IA de novo (11/12/2026: 1ª foto da rajada perdida por timeout).
 */
export async function commitTurnRpc(supabase: any, params: Record<string, unknown>): Promise<{ data: any; error: any }> {
  const first = await supabase.rpc('commit_whatsapp_financial_turn', params)
  const err = first?.error as { code?: string; message?: string } | null
  const timedOut = !!err && (err.code === '57014' || /statement timeout/i.test(String(err.message ?? '')))
  if (!timedOut) return first
  console.warn('[atomic_commit_retry_timeout]', JSON.stringify({ org_id: params.p_organization_id ?? null }))
  await new Promise((r) => setTimeout(r, 1500))
  return await supabase.rpc('commit_whatsapp_financial_turn', params)
}

/**
 * I.61 — Modo fatura: cada linha da fatura vira UMA conta a pagar daquele mês.
 * "5/12 R$ 72,09" grava a 5ª parcela (72,09) com compra na data impressa e
 * vencimento na fatura — nunca recria a série desde a compra (caso Raissa,
 * 11/12/2026: 13 prints viraram 332 contas). Parcela ditada não passa aqui.
 */
export function buildInvoiceLineRow(
  item: TurnItem,
  card: CardDetails | null,
  value: number,
  installments: number,
): Record<string, unknown> {
  const month = String(item.invoice_month)
  const [y, m] = month.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const dueDay = card?.due_day ? Math.min(Number(card.due_day), lastDay) : lastDay
  const due = item.invoice_due_date ?? `${month}-${String(dueDay).padStart(2, '0')}`
  const rawCurrent = Number(item.installment_current)
  const current = installments > 1 && !item.installment_current_unanchored &&
      Number.isFinite(rawCurrent) && rawCurrent >= 1 && rawCurrent <= installments
    ? rawCurrent
    : (installments > 1 ? 1 : null)
  return {
    value: Number(Number(value).toFixed(2)),
    due_date: due,
    purchase_date: item.direction === 'expense' ? (item.date || due) : null,
    paid_date: null,
    status: 'pendente',
    credit_card_id: card?.id ?? null,
    billing_month: month,
    installment_number: current,
    installment_count: installments > 1 ? installments : null,
    recurrence_group_id: null,
    recurring: false,
    recurrence_frequency: null,
  }
}

/**
 * I.61 — Prints sobrepostos da mesma fatura: a linha que JÁ foi gravada por uma
 * foto/turno anterior daquela fatura não entra de novo. Conta multiplicidade:
 * duas compras iguais na MESMA foto continuam as duas (só descontamos o que já
 * existe no banco). Chave: data da compra + valor + parcela X/Y + mês.
 */
export async function dropInvoiceDuplicates(supabase: any, orgId: string, items: TurnItem[]): Promise<TurnItem[]> {
  const invoiceItems = items.filter((it) => !!it.invoice_month)
  if (!invoiceItems.length) return items
  const months = [...new Set(invoiceItems.map((it) => String(it.invoice_month)))]
  const keyOf = (date: unknown, value: unknown, cur: unknown, tot: unknown, month: unknown) =>
    `${String(date ?? '').slice(0, 10)}|${Math.abs(Number(value) || 0).toFixed(2)}|${cur ?? ''}|${tot ?? ''}|${month}`
  const existing = new Map<string, number>()
  try {
    const { data } = await fetchAllRows<any>(() => supabase.from('contas_pagar')
      .select('data_compra, valor, parcela_atual, total_parcelas, billing_month')
      .eq('organization_id', orgId)
      .in('billing_month', months)
      .neq('status', 'cancelado'))
    for (const r of data ?? []) {
      const k = keyOf(r.data_compra, r.valor, r.parcela_atual, r.total_parcelas, r.billing_month)
      existing.set(k, (existing.get(k) ?? 0) + 1)
    }
  } catch (e) {
    console.warn('[invoice_dedup_lookup_failed]', String((e as Error)?.message ?? e))
    return items
  }
  const kept: TurnItem[] = []
  let skipped = 0
  for (const it of items) {
    if (!it.invoice_month) { kept.push(it); continue }
    const installments = Math.max(1, Number(it.installments ?? 1))
    const row = buildInvoiceLineRow(it, null, payableAmount(it), installments)
    const k = keyOf(row.purchase_date, row.value, row.installment_number, row.installment_count, row.billing_month)
    const left = existing.get(k) ?? 0
    if (left > 0) { existing.set(k, left - 1); skipped++; continue }
    kept.push(it)
  }
  if (skipped) console.info('[invoice_duplicates_skipped]', JSON.stringify({ org_id: orgId, skipped, kept: kept.length }))
  return kept
}

export async function buildRows(
  item: TurnItem,
  card: CardDetails | null,
  input: TurnCommitInput,
): Promise<{ rows: Array<Record<string, unknown>>; statusConflict: boolean }> {
  const total = payableAmount(item)
  const installments = Math.max(1, Number(item.installments ?? 1))
  if (item.invoice_month) return { rows: [buildInvoiceLineRow(item, card, total, installments)], statusConflict: false }
  const perInstallment = Number((total / installments).toFixed(2))
  const baseDate = item.date || todayBRT()
  const groupId = installments > 1 ? crypto.randomUUID() : null

  // Move P.1: parcela em curso só entra no banco se sua citação foi provada
  // literalmente na fonte. Sem citação, comportamento é o de hoje (parcela 1).
  const rawCurrent = Number(item.installment_current)
  const installmentCurrent = !item.installment_current_unanchored &&
      Number.isFinite(rawCurrent) && rawCurrent >= 1 && rawCurrent <= installments
    ? rawCurrent
    : 1

  const explicitlyPaid = item.status_request === 'paid' || item.asks_paid_explicitly === true
  const statusResolution = await resolveWaStatus(
    input.supabase,
    input.organization_id,
    item.direction,
    explicitlyPaid,
    installments === 1 && !card,
    baseDate,
  )
  const status = statusResolution.markPaid
    ? (item.direction === 'income' ? 'recebido' : 'pago')
    : 'pendente'

  // Move P.1: recua a data da compra para refletir a parcela em curso.
  // baseDate é a data da parcela atual; a compra original está (atual-1) meses atrás.
  const purchaseDateAnchor = installments > 1 && installmentCurrent > 1
    ? addMonths(baseDate, -(installmentCurrent - 1))
    : baseDate
  const remaining = installments > 1 ? installments - installmentCurrent + 1 : 1

  const rows = Array.from({ length: remaining }, (_, index) => {
    const installmentNumber = installments > 1 ? installmentCurrent + index : null
    const installmentDate = addMonths(baseDate, index)
    const cardDate = card
      ? resolveCardDueDate({
          purchaseDate: installmentDate,
          closingDay: card.closing_day,
          dueDay: card.due_day,
        })
      : null
    return {
      value: perInstallment,
      due_date: cardDate?.data_vencimento ?? installmentDate,
      purchase_date: item.direction === 'expense' ? purchaseDateAnchor : null,
      paid_date: statusResolution.markPaid ? baseDate : null,
      status,
      credit_card_id: card?.id ?? null,
      billing_month: cardDate?.billing_month ?? null,
      installment_number: installmentNumber,
      installment_count: installments > 1 ? installments : null,
      recurrence_group_id: groupId,
      recurring: installments > 1,
      recurrence_frequency: installments > 1 ? 'mensal' : null,
    }
  })
  return { rows, statusConflict: statusResolution.conflict }
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
/** Linha factual do abatimento: total real da fatura após gravar. */
export function cardCreditInvoiceLine(cardName: string | null, billingMonth: string, total: number): string {
  const [, mm] = String(billingMonth).split('-')
  const mes = MESES[Number(mm) - 1] ?? billingMonth
  const valor = Number(total.toFixed(2)).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  return `💳 Abatido na fatura${cardName ? ` *${cardName}*` : ''} de ${mes}. Total agora: *${valor}*`
}

/** Total real da fatura (soma no banco, todas as páginas). null = não deu para ler. */
export async function invoiceTotal(supabase: any, cardId: string, billingMonth: string): Promise<number | null> {
  try {
    const { data, error } = await fetchAllRows<{ valor: unknown }>(() => supabase
      .from('contas_pagar')
      .select('valor')
      .eq('credit_card_id', cardId)
      .eq('billing_month', billingMonth)
      .neq('status', 'cancelado')
      .order('id', { ascending: true }))
    if (error) return null
    return (data ?? []).reduce((acc: number, x: { valor: unknown }) => acc + Number(x.valor ?? 0), 0)
  } catch (_e) {
    return null
  }
}

function summary(item: TurnItem): string {
  const kind = item.direction === 'income' ? 'Receita' : 'Despesa'
  const value = payableAmount(item).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  return `${kind}: ${item.description} · ${value}\n${item.category_slug} › ${item.subcategory_slug}`.slice(0, 120)
}

export async function commitTurnPlan(args: {
  plan: TurnPlan
  envelope: ContextEnvelope
  input: TurnCommitInput
}): Promise<TurnCommitResult> {
  const safety = planIsSafeToExecute(args.plan)
  if (!safety.safe || !['registrar', 'editar', 'cancelar'].includes(args.plan.action)) {
    return { ok: false, error: safety.reason ?? 'not_mutation_plan' }
  }

  try {
    if (args.plan.action === 'editar' || args.plan.action === 'cancelar') {
      const targets = (args.plan.targets ?? [])
        .map((index) => args.envelope.recent_entries.find((entry) => entry.index === index))
        .filter((entry): entry is ContextEnvelope['recent_entries'][number] => !!entry)
      if (targets.length === 0 || targets.length !== args.plan.targets.length) {
        return { ok: false, error: 'mutation_target_not_found' }
      }
      // Move I.16 (Etapa B): "isso era na empresa" MOVE o lançamento entre
      // espaços — não é campo do UPDATE, é a RPC move_entry_workspace, que
      // leva a série inteira e o espelho em transactions. Idempotente: citar
      // o espaço em que o item já está é no-op silencioso, nunca erro.
      let workspaceMoveNote: string | null = null
      const editFields: Record<string, string> = { ...(args.plan.fields ?? {}) }
      const workspaceField = args.plan.action === 'editar' ? String(editFields.workspace ?? '').trim() : ''
      delete editFields.workspace
      delete editFields.workspace_quote
      const moveOnlyReceipt = (): TurnCommitResult => ({
        ok: true,
        reply: `✅ *${targets.length === 1 ? 'Lançamento movido' : 'Lançamentos movidos'}*\n\n${targets.map((target, index) => `${targets.length === 1 ? '' : `${index + 1}. `}*${target.description ?? 'Lançamento'}* · ${formatBrl(Number(target.amount ?? 0))}`).join('\n')}\n\n${workspaceMoveNote}`,
        affected_ids: targets.map((target) => target.id),
        planned_rows: targets.length,
        persisted_rows: targets.length,
        before_state: null,
        after_state: null,
        target_table: targets[0]?.table ?? null,
      })
      if (workspaceField) {
        const dest = (args.input.workspaces ?? []).find((w) => w.id === workspaceField)
        if (!dest) {
          console.warn('[workspace_id_unknown]', JSON.stringify({ workspace_id: workspaceField }))
        } else {
          const moved: string[] = []
          for (const target of targets) {
            const fromOrg = target.org_id ?? args.input.organization_id
            if (fromOrg === dest.orgId) continue // já está lá — idempotente
            const { error: moveError } = await args.input.supabase.rpc('move_entry_workspace', {
              p_user_id: args.input.user_id,
              p_table: target.table,
              p_entry_id: target.id,
              p_to_org: dest.orgId,
            })
            if (moveError) return { ok: false, error: `workspace_move_failed:${moveError.message}` }
            console.info('[workspace_routed]', JSON.stringify({ entry_id: target.id, from_org: fromOrg, to_org: dest.orgId, quoted: true }))
            target.org_id = dest.orgId
            moved.push(target.description ?? 'Lançamento')
          }
          if (moved.length) {
            workspaceMoveNote = dest.type === 'company'
              ? `📦 ${moved.length > 1 ? 'Movidos' : 'Movido'} para a empresa *${dest.name}*.`
              : `📦 ${moved.length > 1 ? 'Movidos' : 'Movido'} para *${dest.name}*.`
            // Cartão do envelope é da org da conversa; trocar cartão JUNTO com
            // a mudança de espaço aplicaria um cartão do espaço errado. O
            // usuário repete a troca no turno seguinte, já com o envelope certo.
            // Move E.2: o schema novo usa card_id (enum) + card_state/_quote/
            // _ambiguous_ids; todos precisam sair junto na travessia de espaço.
            if (editFields.card || editFields.card_id || editFields.card_state) {
              console.info('[workspace_card_cross_org]', JSON.stringify({ moved: moved.length }))
              delete editFields.card
              delete editFields.card_id
              delete editFields.card_state
              delete editFields.card_quote
              delete editFields.card_match_reason
              delete editFields.card_ambiguous_ids
            }
          }
        }
      }
      const built = args.plan.action === 'editar' && Object.keys(editFields).length > 0
        ? await buildAtomicEditChanges(editFields, args.envelope, args.input)
        : { changes: {} as Record<string, unknown>, cardResolution: null as { kind: 'no_cards' | 'not_found' | 'ambiguous'; ids?: string[] } | null }
      const { changes, cardResolution } = built

      // Move E.3: cartão que não resolveu NÃO derruba o turno. Se era o único
      // pedido, vira pergunta (org tem cartão) ou acolhida+direcionamento (org
      // sem cartão). Se veio junto com outros campos, os outros aplicam e o
      // cartão vira aviso no recibo.
      let cardNotice: string | null = null
      if (args.plan.action === 'editar' && cardResolution && Object.keys(changes).length === 0) {
        const target = targets[0]
        const prefix = workspaceMoveNote ? `${workspaceMoveNote}\n\n` : ''
        if (cardResolution.kind === 'no_cards') {
          return {
            ok: true,
            reply: `${prefix}💳 _Você ainda não tem cartão cadastrado, então não dá pra trocar o cartão desse lançamento por aqui. Cadastra seus cartões no app que eu acerto na hora. 🧡_`,
            affected_ids: [],
            planned_rows: 0,
            persisted_rows: 0,
            before_state: null,
            after_state: null,
            target_table: target?.table ?? null,
          }
        }
        // ambiguous ou not_found com cartões cadastrados → pergunta com os cartões reais
        const q = buildCardQuestion({
          item: {
            card_state: cardResolution.kind === 'ambiguous' ? 'ambiguous' : 'unresolved',
            card_quote: String(editFields.card_quote ?? ''),
            card_ambiguous_ids: cardResolution.kind === 'ambiguous' ? (cardResolution.ids ?? []) : [],
          },
          cards: args.envelope.cards,
          target: { id: target.id, table: target.table, description: target.description },
          evidence: args.input.raw_message,
        })
        if (q) {
          await persistCardQuestion(args.input.supabase, args.input.phone, args.input.organization_id, q.slot).catch((e) => {
            console.warn('[edit_card_question_persist_failed]', (e as Error).message)
          })
          return {
            ok: true,
            reply: `${prefix}${q.text}`,
            affected_ids: [],
            planned_rows: 0,
            persisted_rows: 0,
            before_state: null,
            after_state: null,
            target_table: target.table,
          }
        }
        return {
          ok: true,
          reply: `${prefix}💳 _Não consegui identificar o cartão pra trocar. Me diz pelo nome qual dos seus cartões, ou ajusta direto no app. 🧡_`,
          affected_ids: [],
          planned_rows: 0,
          persisted_rows: 0,
          before_state: null,
          after_state: null,
          target_table: target?.table ?? null,
        }
      }
      if (args.plan.action === 'editar' && cardResolution && Object.keys(changes).length > 0) {
        cardNotice = cardResolution.kind === 'no_cards'
          ? '\n\n💳 _Não troquei o cartão (você ainda não tem cartão cadastrado). Os outros campos eu atualizei. 🧡_'
          : '\n\n💳 _Não troquei o cartão (não consegui identificar qual). Me diz pelo nome qual dos seus cartões. 🧡_'
      }
      if (args.plan.action === 'editar' && Object.keys(changes).length === 0) {
        if (workspaceMoveNote) return moveOnlyReceipt()
        return { ok: false, error: 'edit_fields_empty' }
      }

      // "Esse lançamento é em 5x" num lançamento à vista: a série ainda não
      // existe, então ela NASCE aqui antes do commit. Sem isto, a reconciliação
      // morria em `installments_requires_series` e o usuário recebia um erro
      // genérico por um pedido perfeitamente claro.
      const seriesBootstrap = new Map<string, string>()
      const wantsInstallments = Number(changes.installments ?? 0)
      if (args.plan.action === 'editar' && wantsInstallments === 1) {
        for (const target of targets) {
          if (target.recurrence_group_id && Number(target.installment_count ?? 1) !== 1) continue
          delete changes.installments
          console.info('[edit_noop_field]', JSON.stringify({
            field: 'installments',
            value: 1,
            target_id: target.id,
            layer: 'committer',
          }))
        }
        if (Object.keys(changes).length === 0) {
          if (workspaceMoveNote) return moveOnlyReceipt()
          return { ok: false, error: 'edit_fields_idempotent' }
        }
      }
      if (args.plan.action === 'editar' && wantsInstallments > 1) {
        for (const target of targets) {
          if (target.recurrence_group_id) continue
          const nowIso = new Date().toISOString()
          const { data: bootstrapped, error: bootstrapError } = await args.input.supabase
            .from(target.table)
            .update({
              recurrence_group_id: crypto.randomUUID(),
              parcela_atual: 1,
              total_parcelas: wantsInstallments,
              recorrente: true,
              recurrence_frequency: 'mensal',
              updated_at: nowIso,
            })
            .eq('id', target.id)
            .eq('organization_id', target.org_id ?? args.input.organization_id)
            .select('updated_at')
            .maybeSingle()
          if (bootstrapError) return { ok: false, error: `series_bootstrap_failed:${bootstrapError.message}` }
          seriesBootstrap.set(target.id, String(bootstrapped?.updated_at ?? nowIso))
        }
      }

      // Cartão informado depois vale por inteiro (17/12/2026): gravar só o id
      // deixou 3 compras fora da fatura e do limite enquanto o recibo dizia
      // "Cartão: — → Nubank Casa". O pacote sai de `_shared/cardLinkPatch.ts`,
      // o mesmo da resposta à pergunta "qual cartão?".
      const cardLinkByTarget = new Map<string, Record<string, unknown>>()
      const cardLinkSkipped = new Map<string, string>()
      const cardLinkSiblings = new Map<string, Array<{ id: string; changes: Record<string, unknown> }>>()
      const linkCardId = args.plan.action === 'editar' && changes.credit_card_id ? String(changes.credit_card_id) : ''
      if (linkCardId) {
        const card = (await loadCards(args.input, args.envelope)).get(linkCardId)
        const expenseTargets = targets.filter((target) => target.table === 'contas_pagar')
        if (card && expenseTargets.length) {
          const cols = 'id, organization_id, data_compra, data_vencimento, parcela_atual, total_parcelas, credit_card_id, status, recurrence_group_id, billing_month'
          const ids = expenseTargets.map((target) => target.id)
          const { data: anchorRows, error: anchorError } = await args.input.supabase
            .from('contas_pagar').select(cols).in('id', ids)
          if (anchorError) return { ok: false, error: `card_link_context_failed:${anchorError.message}` }
          const anchors = (anchorRows ?? []) as Array<CardLinkPlanRow & { organization_id: string }>
          const groupIds = [...new Set(anchors.map((row) => row.recurrence_group_id).filter((g): g is string => !!g))]
          let siblings: Array<CardLinkPlanRow & { organization_id: string }> = []
          if (groupIds.length) {
            const { data: siblingRows, error: siblingError } = await args.input.supabase
              .from('contas_pagar').select(cols).in('recurrence_group_id', groupIds).neq('status', 'cancelado')
            if (siblingError) return { ok: false, error: `card_link_context_failed:${siblingError.message}` }
            siblings = ((siblingRows ?? []) as Array<CardLinkPlanRow & { organization_id: string }>)
              .filter((row) => !ids.includes(row.id))
          }
          const draft = planCardLink({ anchors, siblings, card })
          const paidMonths = new Set<string>()
          if (draft.months.length) {
            const moving = new Set([...ids, ...siblings.map((row) => row.id)])
            const { data: paidRows, error: paidError } = await fetchAllRows<{ id: string; billing_month: string }>(() => args.input.supabase
              .from('contas_pagar').select('id, billing_month')
              .eq('credit_card_id', card.id).in('billing_month', draft.months).eq('status', 'pago').order('id', { ascending: true }))
            if (paidError) return { ok: false, error: `card_link_context_failed:${paidError.message}` }
            for (const row of (paidRows ?? []) as Array<{ id: string; billing_month: string }>) {
              if (!moving.has(row.id)) paidMonths.add(String(row.billing_month))
            }
          }
          const linkPlan = paidMonths.size ? planCardLink({ anchors, siblings, card, paidMonths }) : draft
          for (const [id, patch] of linkPlan.anchors) cardLinkByTarget.set(id, patch)
          for (const [id, month] of linkPlan.skipped) cardLinkSkipped.set(id, month)
          const orgOf = new Map(siblings.map((row) => [row.id, row.organization_id]))
          for (const sibling of linkPlan.siblings) {
            const org = orgOf.get(sibling.id) ?? args.input.organization_id
            if (!cardLinkSiblings.has(org)) cardLinkSiblings.set(org, [])
            cardLinkSiblings.get(org)!.push(sibling)
          }
          if (cardLinkSkipped.size) {
            const month = billingMonthLabel([...cardLinkSkipped.values()][0])
            console.info('[card_link_invoice_paid]', JSON.stringify({ card_id: card.id, skipped: cardLinkSkipped.size }))
            cardNotice = `${cardNotice ?? ''}\n\n💳 _Não liguei ao *${card.name}* porque a fatura de ${month} já consta como paga. Dá pra ajustar pelo app. 🧡_`
          }
        }
      }
      const changesFor = (target: (typeof targets)[number]): Record<string, unknown> => {
        const base = changesForTarget(changes, target)
        // Move I.70: ao virar despesa <-> receita sem categoria explícita,
        // remapeia categoria incompatível (ex.: "Alimentação › Supermercado"
        // em `contas_receber`) para o par genérico real do catálogo na nova
        // direção (`Receita › Geral` / `Outros › Geral`).
        if (args.plan.action === 'editar' && (base.direction === 'income' || base.direction === 'expense') && !base.category) {
          const flipsTable = (target.table === 'contas_pagar' && base.direction === 'income')
            || (target.table === 'contas_receber' && base.direction === 'expense')
          if (flipsTable) {
            const newDir = base.direction as 'income' | 'expense'
            const catType = String(args.envelope.category_types?.[target.category ?? ''] ?? '').trim().toLowerCase()
            const acceptsNewDir = Boolean(target.category) && Boolean(catType) && (
              newDir === 'income'
                ? ['ambos', 'both', 'receita', 'income', 'receber'].includes(catType)
                : ['ambos', 'both', 'despesa', 'expense', 'pagar'].includes(catType)
            )
            if (!acceptsNewDir) {
              const fallbackPair = genericCatalogPair(args.envelope, newDir)
              if (fallbackPair) {
                base.category = fallbackPair.category
                if (!base.subcategory) base.subcategory = fallbackPair.subcategory ?? null
              }
            }
          }
        }
        if (!linkCardId || target.table !== 'contas_pagar') return base
        const pack = cardLinkByTarget.get(target.id)
        if (pack) return { ...base, ...pack }
        // Fatura de destino paga (ou linha sem data): não liga pela metade.
        delete base.credit_card_id
        return base
      }

      if (linkCardId && targets.every((target) => Object.keys(changesFor(target)).length === 0)) {
        return { ok: true, reply: cardNotice?.trim() || '💳 Não liguei o cartão porque falta a data da compra ou o fechamento do cartão. Você pode conferir no app.',
          affected_ids: [], planned_rows: 0, persisted_rows: 0, before_state: null, after_state: null, target_table: targets[0]?.table ?? null }
      }

      // Cancelar uma OPERAÇÃO cancela todas as linhas dela (parcelas
      // incluídas), numa única transação. Editar age na linha âncora — a RPC
      // propaga campos descritivos e reconcilia a série quando necessário.
      // Move I.16 (Etapa B): alvos podem estar em espaços diferentes — a RPC
      // é chamada UMA vez por org, com os alvos daquela org (o envelope já
      // traz org_id de cada linha).
      const targetsByOrg = new Map<string, typeof targets>()
      for (const target of targets) {
        const org = target.org_id ?? args.input.organization_id
        if (!targetsByOrg.has(org)) targetsByOrg.set(org, [])
        targetsByOrg.get(org)!.push(target)
      }
      const orderedTargets: typeof targets = []
      const persisted: PersistedEntry[] = []
      const affectedIds: string[] = []
      let persistedRows = 0
      let plannedEntries = 0
      if (args.plan.action === 'cancelar') {
        for (const orgId of targetsByOrg.keys()) {
          const scope = await loadMemberScope(args.input.supabase, args.input.user_id, orgId)
          if (!scope.canDelete) {
            console.info('[member_scope_delete_denied]', JSON.stringify({ org_id: orgId, targets: targets.length }))
            return {
              ok: true,
              reply: MEMBER_SCOPE_DELETE_NOTICE,
              affected_ids: [],
              planned_rows: 0,
              persisted_rows: 0,
              before_state: null,
              after_state: null,
              target_table: null,
            }
          }
        }
      }
      for (const [orgId, orgTargets] of targetsByOrg) {
        const entries = args.plan.action === 'cancelar'
          ? orgTargets.flatMap((target) =>
            (target.row_ids?.length ? target.row_ids : [target.id]).map((rowId) => ({
              operation: 'cancel' as const,
              target_id: rowId,
              target_table: target.table,
              expected_updated_at: rowId === target.id ? target.updated_at : null,
              changes: {},
            })))
          : orgTargets.map((target) => ({
            operation: 'update' as const,
            target_id: target.id,
            target_table: target.table,
            expected_updated_at: seriesBootstrap.get(target.id) ?? target.updated_at,
            changes: changesFor(target),
          }))
        const anchorIds = new Set(entries.map((entry) => entry.target_id))
        const siblingEntries = (cardLinkSiblings.get(orgId) ?? [])
          .filter((sibling, index, all) => !anchorIds.has(sibling.id) && all.findIndex((other) => other.id === sibling.id) === index)
          .map((sibling) => ({ operation: 'update' as const, target_id: sibling.id,
            target_table: 'contas_pagar' as const, expected_updated_at: null, changes: sibling.changes }))
        const allEntries = [...entries, ...siblingEntries]
        plannedEntries += allEntries.length
        const { data, error } = await commitTurnRpc(args.input.supabase, {
          p_organization_id: orgId,
          p_user_id: args.input.user_id,
          p_entries: allEntries,
        })
        if (error) {
          // Diagnóstico: sem code/details/hint o lote grande falha em silêncio.
          console.error('[atomic_commit_failed]', JSON.stringify({
            org_id: orgId,
            entries: entries.length,
            code: (error as { code?: string }).code ?? null,
            details: (error as { details?: string }).details ?? null,
            hint: (error as { hint?: string }).hint ?? null,
            message: error.message,
            targets: orgTargets.map((target) => ({
              id: target.id,
              recurrence_group_id: target.recurrence_group_id,
              installment_count: target.installment_count,
            })),
            proposed_changes: changes,
          }))
          const code = (error as { code?: string }).code
          const details = (error as { details?: string }).details
          // Cancelar o que já está cancelado NÃO é erro: é o estado que o
          // usuário pediu, já atingido. A IA entendeu certo e apontou o alvo
          // certo — quem não pode transformar isso em "tive um problema" é o
          // executor. Acolhe e mostra qual lançamento já estava cancelado.
          const alreadyCancelled = `${error.message} ${details ?? ''}`
            .includes('mutation_target_already_cancelled')
          if (args.plan.action === 'cancelar' && alreadyCancelled) {
            console.info('[atomic_commit_already_cancelled]', JSON.stringify({
              entries: entries.length,
              targets: orgTargets.length,
            }))
            const already = orgTargets
              .map((target, index) =>
                `${orgTargets.length === 1 ? '' : `${index + 1}. `}*${target.description ?? 'Lançamento'}* · ${formatBrl(Number(target.amount ?? 0))}`
              )
              .join('\n')
            return {
              ok: true,
              reply: orgTargets.length === 1
                ? `✅ *Esse já estava cancelado*\n\n${already}\n\n_Nada mudou, tá tudo certo. Se era outro lançamento, me diz qual que eu resolvo._`
                : `✅ *Esses já estavam cancelados*\n\n${already}\n\n_Nada mudou, tá tudo certo. Se era outro lançamento, me diz qual que eu resolvo._`,
              affected_ids: [],
              planned_rows: entries.length,
              persisted_rows: 0,
              before_state: null,
              after_state: null,
              target_table: orgTargets[0]?.table ?? null,
            }
          }
          return {
            ok: false,
            error: `atomic_commit_failed:${code ? `${code}:` : ''}${error.message}${details ? ` | ${details}` : ''}`,
          }
        }
        const rows = Number(data?.persisted_rows ?? 0)
        if (rows !== allEntries.length) return { ok: false, error: 'atomic_commit_count_mismatch' }
        const orgPersisted = (Array.isArray(data?.persisted_entries) ? data.persisted_entries : []) as PersistedEntry[]
        if (orgPersisted.length !== allEntries.length) return { ok: false, error: 'atomic_commit_payload_mismatch' }
        orderedTargets.push(...orgTargets)
        persisted.push(...orgPersisted.slice(0, entries.length))
        affectedIds.push(...(Array.isArray(data?.affected_ids) ? data.affected_ids : []))
        persistedRows += rows
      }
       const verb = args.plan.action === 'editar' ? 'atualizado' : 'cancelado'
       // Cancelamento de série gera uma linha de banco POR PARCELA. Imprimir
       // uma linha de recibo por parcela faz o usuário ler duplicidade onde
       // existe uma despesa só — foi exatamente isso que gerou o "ela foi
       // repetida" e derrubou o turno seguinte. Uma operação, uma linha.
       // Nome do cartão vem do catálogo do envelope: recibo nunca mostra id.
       const cardNames = new Map<string, string>(
         (args.envelope.cards ?? []).map((card: any) => [String(card.id), String(card.name ?? card.nome ?? 'cartão')]),
       )
        let unchangedCount = 0
        const alreadyLines: string[] = []
        const singleTarget = orderedTargets.length === 1
        const bodyIndent = singleTarget ? '' : '   '
        const explicitCategoryEdit = Boolean(args.plan.fields?.category || args.plan.fields?.subcategory)
        const lines = args.plan.action === 'cancelar'
          ? orderedTargets.map((target, index) => {
            // Rótulo de ausência nunca é nome no recibo (igual ao registro).
            const description = isNeutralTitle(String(target.description ?? '')) ? '' : (target.description ?? 'Lançamento')
            const amount = Number(target.amount ?? 0)
            const rows = target.row_ids?.length ?? 1
            const numPrefix = singleTarget ? '' : `${index + 1}. `
            const name = description ? `*${description}* · ` : ''
            return rows > 1
              ? `${numPrefix}${name}série de ${rows} parcelas · ${formatBrl(amount)} cada`
              : `${numPrefix}${name}${description ? formatBrl(amount) : `*${formatBrl(amount)}*`}`
          })
          : persisted.map((entry, index) => {
            const row = (entry.after ?? entry.before ?? {}) as Record<string, unknown>
            const before = (entry.before ?? {}) as Record<string, unknown>
            const rawDescription = String(row.descricao ?? orderedTargets[index]?.description ?? 'Lançamento')
            // Rótulo de ausência nunca é nome no recibo (igual ao registro).
            const neutral = isNeutralTitle(rawDescription)
            const description = neutral ? '' : rawDescription
            const amount = Number(row.valor ?? orderedTargets[index]?.amount ?? 0)
           const numPrefix = singleTarget ? '' : `${index + 1}. `
           // Virou parcelado: o recibo mostra a parcela E o total, senão o
           // usuário lê "R$ 101,98" e acha que o valor da compra encolheu.
           const parcelas = Number(row.total_parcelas ?? 0)
           const head = parcelas > 1
             ? `${numPrefix}${neutral ? '' : `*${description}* · `}${parcelas}x de ${formatBrl(amount)} · total ${formatBrl(Number((amount * parcelas).toFixed(2)))}`
             : neutral
               ? `${numPrefix}*${formatBrl(amount)}*`
               : `${numPrefix}*${description}* · ${formatBrl(amount)}`
            // "Atualizado" sem dizer O QUE mudou obriga o usuário a abrir o app
            // pra conferir (12/08/2026, trace 02f37aa4). O recibo mostra o campo
            // que de fato mudou, no formato antes → depois.
            // Virada despesa <-> receita: o fato é a TROCA DE TIPO. Mostrar só
            // "Pago → Pendente" fez o usuário repetir o mesmo pedido cinco
            // vezes achando que nada tinha acontecido (18/08/2026,
            // +351 915 510 863). O tipo é derivado das tabelas, não de copy.
            const fromTable = orderedTargets[index]?.table ?? null
            const toTable = (entry as { target_table?: string | null }).target_table ?? null
            const flipped = !!fromTable && !!toTable && fromTable !== toTable
            const typeLine = flipped
              ? `🔁 Tipo: ${fromTable === 'contas_pagar' ? 'Despesa' : 'Receita'} → *${
                toTable === 'contas_receber' ? 'Receita' : 'Despesa'
              }*`
              : null
            const taxonomyLabels = {
              categoryLabels: args.envelope?.category_labels,
              subcategoryLabels: args.envelope?.subcategory_labels,
            }
            const diff = editDiffLines(before, entry.after as Record<string, unknown> | null, cardNames, taxonomyLabels)
              // Na virada, "pago → recebido" é o MESMO fato transportado.
              // E quando a categoria foi remapeada automaticamente (sem o
              // usuário pedir categoria), `currentStateLine` já mostra o novo
              // par sem poluir o diff (Move I.70).
              .filter((line) => !(flipped && line.startsWith('🔖 Status')))
              .filter((line) => !(flipped && !explicitCategoryEdit && (line.startsWith('📂 Categoria') || line.startsWith('📂 Subcategoria'))))
            const state = currentStateLine(entry.after as Record<string, unknown> | null, {
              table: (toTable ?? fromTable) as 'contas_pagar' | 'contas_receber' | null,
              ...taxonomyLabels,
            })
            const body = typeLine ? [typeLine, ...diff] : diff
            if (!body.length) {
              unchangedCount += 1
              alreadyLines.push(state ? `${head}\n${bodyIndent}${state}` : head)
              body.push('_Nada mudou neste lançamento._')
            }
            if (state) body.push(state)
            return `${head}\n${body.map((d) => `${bodyIndent}${d}`).join('\n')}`
         })

      // Regra 4: nenhum "atualizado" sem campo mudado. Se NADA mudou em
      // nenhum alvo, o recibo é o fato honesto (Move I.33, trace 74371fe5).
      // Move I.56: abatimento editado (ou já gravado) mostra o total REAL da
      // fatura, somado no banco — a mesma linha do registro.
      const invoiceLines: string[] = []
      if (args.plan.action === 'editar' && String(args.plan.fields?.card_credit ?? '').trim() !== '') {
        const seen = new Set<string>()
        for (const entry of persisted) {
          const row = (entry.after ?? entry.before ?? {}) as Record<string, unknown>
          const cardId = row.credit_card_id ? String(row.credit_card_id) : ''
          const month = row.billing_month ? String(row.billing_month) : ''
          if (!cardId || !month || seen.has(`${cardId}:${month}`)) continue
          seen.add(`${cardId}:${month}`)
          const total = await invoiceTotal(args.input.supabase, cardId, month)
          if (total !== null) invoiceLines.push(cardCreditInvoiceLine(cardNames.get(cardId) ?? null, month, total))
        }
      }
      // Regra 4 + Move I.56: nada mudou porque o pedido JÁ estava gravado —
      // o fato é o estado atual, nunca "não mudei nada" com texto de baixa.
      if (args.plan.action === 'editar' && persisted.length > 0 && unchangedCount === persisted.length && !workspaceMoveNote) {
        return { ok: false, error: 'edit_already_applied', reply: editAlreadyAppliedNotice(alreadyLines, invoiceLines) }
      }
      // Antes e depois viram memória do turno: é o que permite "desfaz isso" (1 ou N itens).
      const beforeState = snapshotBatch(
        persisted.map((entry, i) => ({
          row: (entry.before ?? null) as Record<string, unknown> | null,
          table: orderedTargets[i]?.table ?? null,
        })),
      )
      const afterState = snapshotBatch(
        persisted.map((entry, i) => ({
          row: (entry.after ?? null) as Record<string, unknown> | null,
          table: (entry.target_table ?? orderedTargets[i]?.table ?? null) as 'contas_pagar' | 'contas_receber' | null,
        })),
      )
      return {
        ok: true,
        reply: `✅ *${orderedTargets.length === 1 ? 'Lançamento' : `${orderedTargets.length} lançamentos`} ${orderedTargets.length === 1 ? verb : `${verb}s`}*\n\n${lines.join('\n')}${invoiceLines.length ? `\n\n${invoiceLines.join('\n')}` : ''}${workspaceMoveNote ? `\n\n${workspaceMoveNote}` : ''}${cardNotice ?? ''}`,
        affected_ids: affectedIds,
        planned_rows: plannedEntries,
        persisted_rows: persistedRows,
        before_state: beforeState,
        after_state: afterState,
        target_table: orderedTargets[0]?.table ?? null,
      }

    }

    const cards = await loadCards(args.input, args.envelope)
    const statusConflictByDirection = new Map<'expense' | 'income', { organization_id: string; direction: 'expense' | 'income' }>()
    const cardSpaceNotices: string[] = []
    // Move I.16 (Etapa B): workspace_id vira org REAL de gravação. O turno é
    // particionado por org de destino — cada partição vira UMA chamada à RPC,
    // então um turno misto grava nos dois espaços na mesma resposta. Sem
    // sinal na fala, resolveWorkspaceOrgId devolve o espaço PESSOAL.
    const partitions = new Map<string, TurnItem[]>()
    for (const item of args.plan.operations) {
      const { orgId: routedOrgId, unknown } = resolveWorkspaceOrgId(args.input.workspaces, item.workspace_id, args.input.organization_id)
      if (unknown) {
        console.warn('[workspace_id_unknown]', JSON.stringify({ workspace_id: item.workspace_id, item: item.description }))
      }
      // Move I.23: o cartão é PROVA de espaço. Sem espaço citado, um cartão que
      // pertence a outro espaço do próprio usuário leva o item para lá — em vez
      // de gravar no pessoal sem cartão.
      let orgId = routedOrgId
      if (!item.workspace_id && item.card_id) {
        const cardOrg = cards.get(String(item.card_id))?.organization_id
        if (cardOrg && cardOrg !== orgId) {
          console.info('[workspace_from_card]', JSON.stringify({ card_id: item.card_id, org_id: cardOrg }))
          orgId = cardOrg
        }
      }
      if (!partitions.has(orgId)) partitions.set(orgId, [])
      partitions.get(orgId)!.push(item)
    }

    const committed: Array<{
      orgId: string
      orgType: string
      items: TurnItem[]
      plannedRows: number
      persistedEntries: PersistedEntry[]
      data: any
      itemFirstRowIndexes: number[]
    }> = []
    const failedDescriptions: string[] = []
    let firstCommitError: string | null = null
    let invoiceDuplicatesSkipped = 0

    for (const [orgId, partitionItems] of partitions) {
      const monthed = await applyBurstInvoiceMonth(args.input.supabase, orgId, args.input.phone, partitionItems)
      const items = await dropInvoiceDuplicates(args.input.supabase, orgId, monthed)
      if (!items.length) {
        invoiceDuplicatesSkipped += partitionItems.length
        continue
      }
      invoiceDuplicatesSkipped += partitionItems.length - items.length
      const partitionInput: TurnCommitInput = {
        ...args.input,
        organization_id: orgId,
        // Quem tem um espaço só não traz `workspaces`: o tipo vem do próprio
        // input (antes caía em 'personal' e a empresa aprovava tudo sozinha).
        organization_type: args.input.workspaces?.some((w) => w.orgId === orgId)
          ? workspaceTypeOf(args.input.workspaces, orgId)
          : (orgId === args.input.organization_id ? (args.input.organization_type ?? 'personal') : 'company'),
      }
      const partitionType = (partitionInput.organization_type ?? 'individual').toLowerCase()
      const membershipDecision = ['individual', 'couple', 'family', 'personal'].includes(partitionType)
        ? null
        : await loadMembershipDecision(args.input.supabase, args.input.user_id, orgId)
      // Move I.23: o catálogo ofertado ao modelo é o do espaço de destino
      // padrão. Quando a partição grava em OUTRO espaço, a taxonomia é
      // conferida contra o catálogo de lá — o que não existir degrada para a
      // nativa, nunca derruba o turno (regra "taxonomia nunca rejeita turno").
      const taxonomy = orgId !== (args.envelope.catalog_org_id ?? args.input.organization_id)
        ? await loadOrgTaxonomy(args.input.supabase, orgId)
        : null
      const rpcEntriesWithMeta = await Promise.all(items.map(async (item) => {
        let card = resolveCard(item, args.envelope, cards)
        if (card && card.organization_id && card.organization_id !== orgId) {
          // Vínculo de cartão entre espaços corromperia a fatura. Fica sem
          // cartão — e o recibo DIZ o fato, nunca silêncio.
          console.info('[workspace_card_cross_org]', JSON.stringify({ item: item.description, org_id: orgId, card_id: card.id }))
          const spaceName = workspaceNameOf(args.input.workspaces, card.organization_id ?? '')
          cardSpaceNotices.push(
            `💳 Gravei *${item.description}* sem cartão — *${card.name}* é do espaço${spaceName ? ` *${spaceName}*` : ' outro'}.`,
          )
          card = null
        }
        const built = await buildRows(item, card, partitionInput)
        if (built.statusConflict && !statusConflictByDirection.has(item.direction)) {
          statusConflictByDirection.set(item.direction, { organization_id: orgId, direction: item.direction })
        }
        const taxo = sanitizeTaxonomy(item, taxonomy)
        return {
          entry: {
            operation: 'insert',
            direction: item.direction,
            amount: payableAmount(item),
            description: item.description,
            category: taxo.category,
            subcategory: taxo.subcategory,
            subcategory_suggestion: item.subcategory_suggestion ?? null,
            observation: item.observation ?? null,
            counterparty_name: item.description,
            raw_message: args.input.raw_message,
            phone: args.input.phone,
            source_message_id: sourceMessageIdOf(item, args.input),
            image_url: args.input.media_type === 'image' ? args.input.media_url ?? null : null,
            audio_url: args.input.media_type === 'audio' ? args.input.media_url ?? null : null,
            audit_status: auditStatus(partitionInput, membershipDecision, payableAmount(item)),
            ai_summary: summary(item),
            // Move I.54: abatimento só existe em gasto com cartão; o banco
            // aplica o sinal negativo (amount segue positivo no contrato).
            card_credit: item.direction === 'expense' && item.card_credit === true
              && (built.rows.some((r) => !!r.credit_card_id) || !!item.invoice_month) ? true : undefined,
            // I.61 — linha de fatura: o banco aceita abatimento sem cartão cadastrado.
            is_statement: item.invoice_month ? true : undefined,
            rows: built.rows,
          },
          rowCount: built.rows.length,
        }
      }))
      const rpcEntries = rpcEntriesWithMeta.map((m) => m.entry)
      let rowOffset = 0
      const itemFirstRowIndexes = rpcEntriesWithMeta.map((m) => {
        const idx = rowOffset
        rowOffset += m.rowCount
        return idx
      })

      const plannedRows = rpcEntries.reduce((sum, entry) => sum + entry.rows.length, 0)
      const { data, error } = await commitTurnRpc(args.input.supabase, {
        p_organization_id: orgId,
        p_user_id: args.input.user_id,
        p_entries: rpcEntries,
      })
      const persistedRows = Number(data?.persisted_rows ?? 0)
      const persistedEntries = (Array.isArray(data?.persisted_entries) ? data.persisted_entries : []) as PersistedEntry[]
      if (error || persistedRows !== plannedRows || persistedEntries.length !== plannedRows) {
        console.error('[workspace_partition_failed]', JSON.stringify({
          org_id: orgId,
          message: error?.message ?? `count_mismatch:${persistedRows}/${plannedRows}`,
        }))
        failedDescriptions.push(...items.map((item) => item.description))
        if (!firstCommitError) {
          firstCommitError = error
            ? `atomic_commit_failed:${error.message}`
            : `atomic_commit_count_mismatch:${persistedRows}/${plannedRows}`
        }
        continue
      }
      console.info('[workspace_routed]', JSON.stringify({ org_id: orgId, items: items.length, quoted: items.some((item) => !!item.workspace_id) }))
      committed.push({ orgId, orgType: partitionInput.organization_type ?? 'personal', items, plannedRows, persistedEntries, data, itemFirstRowIndexes })
    }

    // Resposta honesta: TUDO falhou = erro. Parte gravou = recibo mostra o
    // que gravou E o que faltou — nunca silêncio sobre a parte que faltou.
    if (committed.length === 0) {
      // Foto 100% repetida (tudo já gravado por outra foto da fatura) não é
      // falha: nada novo para gravar, sem nova tentativa e sem aviso de perda.
      if (invoiceDuplicatesSkipped > 0 && !firstCommitError) {
        console.info('[invoice_all_duplicates]', JSON.stringify({ skipped: invoiceDuplicatesSkipped }))
        return { ok: true, all_invoice_duplicates: true, reply: '👍 Essas compras já estavam anotadas na fatura. Nada repetido.', registered_items: [], transaction_ids: [], ledger_ids: [], planned_rows: 0, persisted_rows: 0 }
      }
      return { ok: false, error: firstCommitError ?? 'atomic_commit_failed' }
    }

    const hasMultipleSpaces = (args.input.workspaces?.length ?? 0) > 1 || !!args.input.has_multiple_spaces
    const receipts: string[] = []
    const registeredItems: NonNullable<TurnCommitResult['registered_items']> = []
    const allTransactionIds: string[] = []
    const allLedgerIds: string[] = []
    let plannedRowsTotal = 0
    let persistedRowsTotal = 0

    for (const part of committed) {
      plannedRowsTotal += part.plannedRows
      persistedRowsTotal += Number(part.data?.persisted_rows ?? 0)
      allTransactionIds.push(...(Array.isArray(part.data?.transaction_ids) ? part.data.transaction_ids : []))
      allLedgerIds.push(...(Array.isArray(part.data?.ledger_ids) ? part.data.ledger_ids : []))

      // Mapeia cada item do plano à sua PRIMEIRA linha persistida. O filtro
      // anterior quebrava quando installment_current > 1 porque não existia
      // mais uma linha com parcela_atual = 1; o recibo omitia itens ou alinhava
      // índices errados. Usamos os offsets computados antes do RPC.
      const renderedItems: any[] = []
      for (let index = 0; index < part.items.length; index++) {
        const item = part.items[index]
        const entry = part.persistedEntries[part.itemFirstRowIndexes[index]]
        if (!entry || entry.operation !== 'insert') continue
        // Move P.2 — o recibo lê o CONTRATO DE INSERÇÃO devolvido pelo banco
        // (objeto plano). `before`/`after` só existem em update/cancel; lê-los
        // aqui zerava valor, invertia status e apagava cartão/parcela.
        const installments = Math.max(1, Number(entry.installment_count ?? item.installments ?? 1))
        const installmentCurrent = installments > 1
          ? Number(entry.installment_number ?? item.installment_current ?? 1)
          : null
        const perInstallment = Number(
          entry.amount_per_installment ?? entry.amount_total ?? item.amount ?? 0,
        )
        // O total vem pronto do banco: nada de valor × parcelas no cliente.
        const isCardCredit = item.direction === 'expense' && item.card_credit === true && !!entry.credit_card_id
        const sign = isCardCredit ? -1 : 1
        const amountTotal = sign * Math.abs(Number(entry.amount_total ?? perInstallment))
        const cardId = entry.credit_card_id ?? null
        const card = cardId ? cards.get(cardId) ?? null : null
        const category = entry.category ?? item.category_slug ?? null
        const subcategory = entry.subcategory ?? item.subcategory_slug ?? null

        renderedItems.push({
          persisted_id: entry.ledger_id ? String(entry.ledger_id) : null,
          persisted_table: (item.direction === 'income' ? 'contas_receber' : 'contas_pagar') as
            'contas_pagar' | 'contas_receber',
          org_id: part.orgId,
          type: item.direction,
          amount_total: amountTotal,
          amount_per_installment: sign * Math.abs(perInstallment),
          installments,
          installment_current: installmentCurrent ?? 1,
          // Sem isto a observação do áudio/cupom morre no recibo e o Magic Link
          // abre o item "sem contexto" — foi o que aconteceu no lote de 04/08.
          observation: entry.observation ?? item.observation ?? null,
          description: entry.description ?? item.description ?? 'Lançamento',
          category,
          subcategory,
          category_display_name: args.envelope.category_labels[category ?? ''] ?? category ?? null,
          // Recibo nunca imprime slug técnico ("manutencao_sistema_lovable_").
          subcategory_display_name: subcategory
            ? (args.envelope.subcategory_labels?.[`${category ?? ''}:${String(subcategory).toLowerCase()}`]
              ?? humanizeTaxonomyLabel(subcategory))
            : null,
          card_name: card?.name ?? null,
          credit_card_id: cardId ? String(cardId) : null,
          billing_month: entry.billing_month ?? null,
          due_date: String(entry.due_date ?? item.date ?? todayBRT()),
          purchase_date: entry.purchase_date ?? (item.date as string | null) ?? todayBRT(),
          classification_source: item.subcategory_estimated ? 'generic_fallback' : 'ai',
          subcategory_estimated: !!item.subcategory_estimated,
          // "Gastei 57": lançamento sem objeto tem casa própria. O recibo não
          // pode culpar o catálogo por uma informação que o usuário não deu.
          no_detail: !!item.no_detail,
          // Recibo honesto: quem já entra quitado lê "pago em", não "vence em".
          is_paid: entry.status === 'pago' || entry.status === 'recebido',
          // Só faz sentido pedir L2 quando o L1 realmente tem opção específica.
          l1_has_specific_subs: ((args.envelope.categories[category ?? ''] ?? []) as string[])
            .some((o) => !['geral', 'outros', 'sem detalhe informado', 'sem categoria especifica']
              .includes(o.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase())),
        } as const)
      }

      // Recibo recebe a visão pública (sem persisted_id/credit_card_id internos).
      receipts.push(renderBatchAutoRegistered({
        items: renderedItems.map((r) => ({
          type: r.type,
          amount_total: r.amount_total,
          amount_per_installment: r.amount_per_installment,
          installments: r.installments,
          installment_current: r.installment_current,
          card_name: r.card_name,
          billing_month: r.billing_month,
          description: r.description,
          observation: r.observation,
          due_date: r.due_date,
          purchase_date: r.purchase_date,
          is_paid: r.is_paid,
          category: r.category,
          subcategory: r.subcategory,
          category_display_name: r.category_display_name,
          subcategory_display_name: r.subcategory_display_name,
          classification_source: r.classification_source,
          subcategory_estimated: r.subcategory_estimated,
          no_detail: r.no_detail,
          l1_has_specific_subs: r.l1_has_specific_subs,
        })),
        // O rótulo do espaço vem da org em que a partição GRAVOU — não da org
        // da conversa (era o que imprimia "na empresa" num gasto pessoal).
        spaceLabel: spaceReceiptLabel(part.orgType, hasMultipleSpaces),
        // Move E.1: a dica de edição só oferta "cartão" se a org tem cartão.
        hasCards: (args.envelope.cards?.length ?? 0) > 0,
        // Move I.70: no fluxo ao vivo a dica entra pelo orçamento único do rodapé.
        includeEditHint: false,
      }))

      // Move I.54: abatimento mostra o total REAL da fatura depois de gravar
      // (soma no banco), nunca conta da IA.
      for (const r of renderedItems) {
        if (r.type !== 'expense' || r.amount_total >= 0 || !r.credit_card_id || !r.billing_month) continue
        const total = await invoiceTotal(args.input.supabase, r.credit_card_id, r.billing_month)
        if (total !== null) receipts.push(cardCreditInvoiceLine(r.card_name, r.billing_month, total))
      }

      registeredItems.push(...renderedItems)
    }

    // I.62 — fatura sem cartão cadastrado: as linhas ficam salvas e marcadas
    // (`invoice_unlinked`) para juntar ao cartão depois, em Meus cartões.
    // Convite uma vez a cada 30 dias por espaço.
    const unlinkedInvoice = registeredItems.some((r: any) => r.type === 'expense' && !r.credit_card_id)
      && args.plan.operations.some((it) => !!it.invoice_month)
    if (unlinkedInvoice && allLedgerIds.length) {
      const { error: markError } = await args.input.supabase
        .from('contas_pagar')
        .update({ invoice_unlinked: true })
        .in('id', allLedgerIds)
        .is('credit_card_id', null)
        .not('billing_month', 'is', null)
      if (markError) console.warn('[invoice_unlinked_mark_failed]', JSON.stringify({ error: markError.message }))
      const invite = await claimNotice(args.input.supabase, {
        organization_id: args.input.organization_id,
        phone: args.input.phone,
        key: 'invoice_unlinked_card_invite',
        ttlSeconds: 30 * 24 * 3600,
        scope: 'org',
      })
      if (invite) {
        receipts.push('💳 _Esses gastos da fatura já estão salvos. Cadastre o cartão em *Meus cartões* que eu junto essas compras nele em um toque._')
      }
    }

    if (failedDescriptions.length) {
      receipts.push(`_Não consegui gravar: ${failedDescriptions.join(', ')}. Me reenvie só ${failedDescriptions.length > 1 ? 'esses itens' : 'esse item'} que eu registro._`)
    }

    return {
      ok: true,
      reply: `${receipts.filter(Boolean).join('\n\n')}${cardSpaceNotices.length ? `\n\n${cardSpaceNotices.join('\n')}` : ''}`,
      transaction_ids: allTransactionIds,
      ledger_ids: allLedgerIds,
      planned_rows: plannedRowsTotal,
      persisted_rows: persistedRowsTotal,
      registered_items: registeredItems,
      status_conflict_targets: [...statusConflictByDirection.values()],
    }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

function formatBrl(value: number): string {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

/**
 * Aritmética de parcela — nunca semântica.
 *
 * O contrato de dinheiro diz que `amount` é sempre o TOTAL. Numa série já
 * existente, mudar só o total pela via de update comum grava o total na linha
 * âncora e a série fica com uma parcela gorda (18/08/2026, +351 915 510 863:
 * "3x de R$ 194,40 · total R$ 583,20"). Aqui o total volta a ser distribuído
 * pela própria quantidade de parcelas do alvo, usando a reconciliação que a
 * RPC já faz. Nada é decidido: só contado.
 */
function changesForTarget(
  changes: Record<string, unknown>,
  target: { installment_count?: number | null },
): Record<string, unknown> {
  const parcels = Number(target.installment_count ?? 0)
  const out = { ...changes }
  const per = Number(out.installment_amount ?? 0)
  delete out.installment_amount
  if (per > 0 && parcels > 1 && out.amount === undefined) {
    out.amount = Number((per * parcels).toFixed(2))
  } else if (per > 0 && parcels <= 1 && out.amount === undefined) {
    // Sem série, "valor da parcela" é o valor mesmo.
    out.amount = per
  }
  if (out.amount !== undefined && out.installments === undefined && parcels > 1) {
    out.installments = parcels
  }
  return out
}


async function buildAtomicEditChanges(
  fields: Record<string, string>,
  envelope: ContextEnvelope,
  input: TurnCommitInput,
): Promise<{ changes: Record<string, unknown>; cardResolution: { kind: 'no_cards' | 'not_found' | 'ambiguous'; ids?: string[] } | null }> {
  const changes: Record<string, unknown> = {}
  // Número que SAIU DO MODELO: separador decidido pelo separador final.
  // "50.00" é cinquenta, não cinco mil (14/08/2026, trace 0018c3ad).
  const parseAmount = (value: string): number => parseModelNumber(value)


  if (fields.description) changes.description = fields.description.trim()
  if (fields.amount) {
    const amount = parseAmount(fields.amount)
    if (Number.isFinite(amount) && amount > 0) changes.amount = amount
  }
  if (fields.category) changes.category = fields.category.trim()
  if (fields.subcategory) changes.subcategory = fields.subcategory.trim()
  // Data e baixa de lançamento existente são app-only. Esta camada é a defesa
  // final: mesmo um plano fora do contrato nunca grava esses campos por WA.
  if (fields.observation !== undefined) changes.observation = fields.observation.trim()
  // Troca de despesa <-> receita: a RPC move a linha de tabela mantendo origem.
  if (fields.direction) {
    const direction = fields.direction.trim().toLowerCase()
    if (direction !== 'expense' && direction !== 'income') throw new Error('invalid_direction')
    changes.direction = direction
  }
  // Parcelamento: a RPC reconcilia a SÉRIE inteira, nunca uma parcela isolada.
  if (fields.installments) {
    const installments = Number(String(fields.installments).replace(/[^0-9]/g, ''))
    if (!Number.isInteger(installments) || installments < 1) throw new Error('invalid_installments')
    changes.installments = installments
    // "são 5 de 101,98": o usuário falou a PARCELA. O contrato de dinheiro é
    // único — o que vai pro banco é sempre o total, calculado aqui.
    if (fields.installment_amount) {
      const per = parseAmount(fields.installment_amount)
      if (Number.isFinite(per) && per > 0) {
        changes.amount = Number((per * installments).toFixed(2))
      }
    }
  } else if (fields.installment_amount) {
    // "O valor da parcela é 64.80" sem repetir o número de parcelas: quem sabe
    // quantas são é o próprio alvo. Guardado cru aqui e convertido em total
    // por alvo em `changesForTarget` (18/08/2026, +351 915 510 863).
    const per = parseAmount(fields.installment_amount)
    if (Number.isFinite(per) && per > 0) changes.installment_amount = per
  }

  // Move E.3: cartão que não resolve NUNCA derruba o turno. Antes, um
  // `card_not_found` (org sem cartão, ou "Crédito" enfiado no campo livre)
  // abortava TUDO — inclusive outros campos válidos. Agora o desfeixo do
  // cartão sobe como `cardResolution` pro caller, que vira pergunta (org
  // com cartão) ou acolhida+direcionamento (org sem cartão). (Incidente
  // 26/08, trace 751de68c — "Aptamil" numa org sem cartão.)
  let cardResolution: { kind: 'no_cards' | 'not_found' | 'ambiguous'; ids?: string[] } | null = null
  const cardIdValue = (fields.card_id ?? fields.card) as string | undefined
  if (cardIdValue) {
    const value = String(cardIdValue).trim()
    const key = value.toLocaleLowerCase('pt-BR')
    const byId = envelope.cards.filter((card) => String(card.id) === value)
    const byExact = envelope.cards.filter((card) =>
      card.name.trim().toLocaleLowerCase('pt-BR') === key || card.last_four_digits === value)
    const matches = byId.length ? byId : byExact
    if (matches.length === 1) {
      const cards = await loadCards(input, envelope)
      const card = cards.get(matches[0].id)
      if (card) changes.credit_card_id = card.id
      else cardResolution = { kind: 'not_found' }
    } else if (matches.length > 1) {
      cardResolution = { kind: 'ambiguous', ids: matches.map((c) => String(c.id)) }
    } else {
      cardResolution = envelope.cards.length === 0 ? { kind: 'no_cards' } : { kind: 'not_found' }
    }
  } else if (fields.card_state === 'ambiguous' || fields.card_state === 'unresolved') {
    // A IA declarou dúvida (card_state) em vez de chutar id.
    const rawIds = fields.card_ambiguous_ids
    const ids = Array.isArray(rawIds)
      ? (rawIds as unknown[]).map(String)
      : String(rawIds ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    cardResolution = envelope.cards.length === 0 ? { kind: 'no_cards' } : { kind: 'ambiguous', ids }
  }
  // Move I.54: abatimento liga/desliga o sinal no banco sem exigir o valor de novo.
  if (fields.card_credit !== undefined && fields.card_credit !== null && String(fields.card_credit).trim() !== '') {
    changes.card_credit = String(fields.card_credit).trim().toLowerCase() === 'true'
  }
  if (Object.keys(changes).length === 0 && !cardResolution) throw new Error('empty_edit_changes')
  return { changes, cardResolution }
}