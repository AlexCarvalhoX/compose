/**
 * Cartão em dúvida vira PERGUNTA, nunca campo vazio.
 *
 * Incidente 04/08/2026 (traces e5ce949f e 2582c089): a leitura do print dizia
 * "Sicoob", a org tinha dois cartões Sicoob, e o lançamento da Havan foi gravado
 * sem cartão — sem uma única pergunta. O resolver descartava a escolha da IA em
 * silêncio (`[card_choice_dropped]`).
 *
 * Agora a dúvida é um ESTADO com continuidade:
 *   1. o lançamento é gravado (dinheiro nunca espera pergunta);
 *   2. o recibo traz um menu com os cartões REAIS da organização;
 *   3. a resposta do usuário é interpretada pela IA no turno seguinte via
 *      <MENU_PENDENTE> — sem regex de dígito — e cai aqui pra ser aplicada.
 *
 * Este módulo NÃO faz matching de nome/emissor. Ele só materializa as opções
 * que a IA já produziu (ou, quando ela não concluiu, o catálogo da org) e
 * executa a escolha final do usuário.
 */

import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'
import { planCardLink, type CardLinkPlanRow } from '../../_shared/cardLinkPatch.ts'
import { fetchAllRows } from '../../_shared/fetchAllRows.ts'
import { sanitizeQuoteForDisplay } from '../../_shared/whatsapp/quoteDisplay.ts'

/** Prefixo do option_id. Estável: é o que a IA copia do <MENU_PENDENTE>. */
export const CARD_CHOICE_OPTION_PREFIX = 'card_choice:'
/** Opção de escape: o lançamento fica sem cartão mesmo. */
export const CARD_CHOICE_NONE_OPTION = 'card_choice:none'
/** Janela da pergunta. Curta o bastante pra não confundir turnos distantes. */
export const CARD_CHOICE_TTL_MS = 60 * 60_000
/** Nunca listar um catálogo inteiro numa mensagem de WhatsApp. */
const MAX_OPTIONS = 6

export interface CardChoiceOption {
  option_id: string
  /** Número EXIBIDO ao usuário. Fonte única do "4 = Sicoob Mayra". */
  index?: number
  label: string
  card_id: string | null
}

export interface CardChoiceSlot {
  kind: 'card_choice'
  created_at: string
  quote: string | null
  /** false = pergunta aberta (sem lista): número não resolve nada. */
  numbered?: boolean
  target_id: string
  target_table: 'contas_pagar' | 'contas_receber'
  description: string | null
  /**
   * Lote: os DEMAIS lançamentos do mesmo turno cobertos pela pergunta.
   * Ausente = pergunta de alvo único (comportamento de sempre).
   */
  extra_targets?: Array<{
    id: string
    table: 'contas_pagar' | 'contas_receber'
    description: string | null
  }>
  options: CardChoiceOption[]
}


interface CardLite { id: string; name: string; last_four_digits?: string | null }

function cardText(card: CardLite): string {
  const digits = card.last_four_digits ? ` · final ${card.last_four_digits}` : ''
  return `${card.name}${digits}`
}

const DIGIT_EMOJI = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣']

function norm(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/**
 * Palavras que não identificam emissor nenhum — bandeira, produto, ruído.
 * Não é dicionário de bancos: é o oposto, a lista do que NÃO prova banco.
 */
const NAME_NOISE = new Set([
  'cartao', 'card', 'credito', 'debito', 'final', 'visa', 'master', 'mastercard',
  'elo', 'amex', 'hipercard', 'gold', 'black', 'platinum', 'empresarial', 'pessoal',
  'meu', 'minha', 'conta', 'banco',
])

function nameTokens(name: string): string[] {
  return norm(name)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !NAME_NOISE.has(t))
}

/**
 * Cartões da org cujo nome aparece na evidência lida (leitura da tela, citação).
 * Isto não escolhe cartão — apenas encurta o menu para o emissor que a pessoa
 * mandou. Sem evidência, o menu é o catálogo ativo.
 */
function cardsMatchingEvidence(cards: CardLite[], evidence: string): CardLite[] {
  const hay = norm(evidence)
  if (!hay) return []
  return cards.filter((c) => nameTokens(c.name).some((t) => hay.includes(t)))
}

/**
 * Monta a pergunta a partir do ESTADO de cartão que o resolver produziu.
 *
 * - `ambiguous`  → lista os candidatos que a própria IA apontou.
 * - `unresolved` → a dúvida NUNCA sai muda: lista os cartões do emissor lido
 *   e, sem emissor legível, os cartões ativos da organização.
 *
 * Devolve null só quando não há estado de dúvida ou a org não tem cartão.
 */
export function buildCardQuestion(args: {
  item: { card_state?: string; card_quote?: string; card_ambiguous_ids?: string[] }
  cards: CardLite[]
  target: { id: string; table: 'contas_pagar' | 'contas_receber'; description?: string | null }
  /**
   * Lote: demais lançamentos do turno SEM cartão resolvido. A pergunta cobre
   * todos de uma vez — a escolha do usuário vale para o lote inteiro.
   */
  extraTargets?: Array<{
    id: string
    table: 'contas_pagar' | 'contas_receber'
    description?: string | null
  }>
  /** Leitura da tela / texto do turno: encurta o menu ao emissor citado. */
  evidence?: string
}): { text: string; slot: CardChoiceSlot } | null {
  const state = args.item.card_state
  if (state !== 'ambiguous' && state !== 'unresolved') return null

  const byId = new Map(args.cards.map((c) => [String(c.id), c]))
  const declared: CardLite[] = (args.item.card_ambiguous_ids ?? [])
    .map((id) => byId.get(String(id)))
    .filter((c): c is CardLite => !!c)

  const evidence = [args.evidence, args.item.card_quote].filter(Boolean).join('\n')
  const byEvidence = declared.length ? [] : cardsMatchingEvidence(args.cards, evidence)
  const candidates: CardLite[] = declared.length
    ? declared
    : (byEvidence.length ? byEvidence : args.cards)

  if (candidates.length < 1) return null

  const quote = sanitizeQuoteForDisplay(args.item.card_quote)
  // Menu curto pelo emissor lido: o usuário confirma num toque.
  const narrowed = declared.length > 0 || byEvidence.length > 0

  const options: CardChoiceOption[] = candidates.slice(0, MAX_OPTIONS).map((card, index) => ({
    option_id: `${CARD_CHOICE_OPTION_PREFIX}${card.id}`,
    index: index + 1,
    label: `${DIGIT_EMOJI[index] ?? `${index + 1}.`} ${cardText(card)}`,
    card_id: String(card.id),
  }))
  options.push({
    option_id: CARD_CHOICE_NONE_OPTION,
    index: options.length + 1,
    label: `${DIGIT_EMOJI[options.length] ?? `${options.length + 1}.`} Nenhum desses — deixa sem cartão`,
    card_id: null,
  })

  const extras = (args.extraTargets ?? []).filter((t) => t.id && t.id !== args.target.id)
  const batchSize = 1 + extras.length

  const header = batchSize > 1
    ? (narrowed
      ? `💳 _Essas ${batchSize} compras foram no cartão, mas não dá pra saber qual dos seus. Qual foi?_`
      : (quote
        ? `💳 _Li *${quote}* nessas ${batchSize} compras, mas não consegui identificar o cartão. Qual desses?_`
        : `💳 _Não consegui identificar o cartão dessas ${batchSize} compras. Qual desses?_`))
    : (narrowed
      ? '💳 _Essa compra foi no cartão, mas não dá pra saber qual dos seus. Qual foi?_'
      : (quote
        ? `💳 _Li *${quote}* nessa compra, mas não consegui identificar o cartão. Qual desses?_`
        : '💳 _Não consegui identificar o cartão dessa compra. Qual desses?_'))

  const text = `\n\n${header}\n${
    options.map((o) => o.label).join('\n')
  }\n\n_Pode responder pelo número ou pelo nome do cartão._`

  return {
    text,
    slot: {
      kind: 'card_choice',
      created_at: new Date().toISOString(),
      quote,
      numbered: true,

      target_id: args.target.id,
      target_table: args.target.table,
      description: args.target.description ?? null,
      ...(extras.length > 0
        ? {
            extra_targets: extras.map((t) => ({
              id: t.id,
              table: t.table,
              description: t.description ?? null,
            })),
          }
        : {}),
      options,
    },
  }
}


/** Persiste a pergunta viva. Qualquer outra pergunta numerada morre aqui. */
export async function persistCardQuestion(
  supabase: any,
  phone: string,
  organizationId: string,
  slot: CardChoiceSlot,
): Promise<void> {
  await writePendingQuestion(supabase, phone, organizationId, 'card_choice', slot)
}

/** Lê o slot vivo (respeitando TTL). Não consome. */
export async function loadCardChoiceSlot(
  supabase: any,
  phone: string,
): Promise<CardChoiceSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.card_choice as CardChoiceSlot | undefined
  if (!slot || slot.kind !== 'card_choice') return null
  const ageMs = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(ageMs) || ageMs > CARD_CHOICE_TTL_MS) return null
  return slot
}

/**
 * Número dito → opção do menu, SEM modelo.
 *
 * Incidente 05/08/2026: o usuário respondeu "4" (Sicoob Mayra) e o lançamento
 * foi parar no Sicredi (opção 5) — o modelo deslocou o índice em um. Escolher
 * item de um menu que o próprio sistema numerou é indexação, não interpretação.
 * Só resolve quando a mensagem INTEIRA é o número.
 */
export function resolveCardChoiceByNumber(
  slot: CardChoiceSlot,
  message: string,
): CardChoiceOption | null {
  if (slot.numbered === false) return null
  const raw = String(message ?? '')
    .replace(/[\u0030-\u0039]\uFE0F?\u20E3/g, (m) => m[0]) // 4️⃣ → 4
    .trim()
    .toLowerCase()
  const match = raw.match(/^(?:op(?:ç|c)(?:ão|ao)\s*)?(\d{1,2})[.)°º]?$/)
  if (!match) return null
  const wanted = Number(match[1])
  if (!Number.isFinite(wanted) || wanted < 1) return null
  const byIndex = slot.options.find((o, i) => (o.index ?? i + 1) === wanted)
  return byIndex ?? null
}


async function clearCardChoiceSlot(
  supabase: any,
  phone: string,
  organizationId: string,
): Promise<void> {
  const state = await readState(supabase, phone)
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object')
    ? { ...state.menu_payload as Record<string, unknown> }
    : {}
  delete payload.card_choice
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}

/**
 * Aplica a escolha do usuário ao lançamento já gravado.
 *
 * Vincular cartão não é só gravar um id: a linha muda de fatura. Por isso o
 * `billing_month` e o vencimento são recalculados a partir da data de compra —
 * e, em compra parcelada, para TODAS as parcelas da série.
 */
export async function applyCardChoice(args: {
  supabase: any
  organizationId: string
  phone: string
  optionId: string
}): Promise<
  | { ok: true; outcome: 'linked'; card_name: string; description: string | null; rows: number; entries: number }
  | { ok: true; outcome: 'declined'; description: string | null }
  | { ok: false; reason: 'expired' | 'unknown_option' | 'card_missing' | 'target_gone' | 'update_failed' | 'invoice_paid' }
> {
  const slot = await loadCardChoiceSlot(args.supabase, args.phone)
  if (!slot) return { ok: false, reason: 'expired' }
  const option = slot.options.find((o) => o.option_id === args.optionId)
  if (!option) return { ok: false, reason: 'unknown_option' }
  console.info('[card_choice_index]', JSON.stringify({
    option_id: option.option_id,
    index: option.index ?? null,
    label: option.label,
  }))


  if (!option.card_id) {
    await clearCardChoiceSlot(args.supabase, args.phone, args.organizationId)
    return { ok: true, outcome: 'declined', description: slot.description }
  }

  const { data: card } = await args.supabase
    .from('credit_cards')
    .select('id, name, closing_day, due_day')
    .eq('id', option.card_id)
    .eq('organization_id', args.organizationId)
    .maybeSingle()
  if (!card) return { ok: false, reason: 'card_missing' }

  // Despesa em cartão vive em contas_pagar. Receita nunca entra aqui.
  // Lote: a escolha vale para TODOS os alvos da pergunta — não só o primeiro
  // (13/09/2026: usuário respondeu "2" e só 1 de 3 compras do lote mudou de
  // cartão). Cada alvo ainda expande para as parcelas da própria série.
  const targets = [
    { id: slot.target_id, table: slot.target_table, description: slot.description },
    ...(Array.isArray(slot.extra_targets) ? slot.extra_targets : []),
  ].filter((t) => t.table === 'contas_pagar')
  if (targets.length === 0) return { ok: false, reason: 'update_failed' }

  const cols = 'id, user_id, data_compra, data_vencimento, recurrence_group_id, parcela_atual, total_parcelas, credit_card_id, status, billing_month, updated_at'
  const anchors: Array<CardLinkPlanRow & { user_id: string; updated_at: string }> = []
  const siblings: CardLinkPlanRow[] = []
  for (const target of targets) {
    const { data: anchor, error } = await args.supabase.from('contas_pagar')
      .select(cols).eq('id', target.id).eq('organization_id', args.organizationId).neq('status', 'cancelado').maybeSingle()
    if (error) return { ok: false, reason: 'update_failed' }
    if (!anchor) { console.info('[card_choice_target_gone]', JSON.stringify({ id: target.id })); continue }
    anchors.push(anchor)
    if (anchor.recurrence_group_id) {
      const { data: rows, error: seriesError } = await fetchAllRows<CardLinkPlanRow>(() => args.supabase.from('contas_pagar')
        .select(cols).eq('organization_id', args.organizationId).eq('recurrence_group_id', anchor.recurrence_group_id)
        .neq('status', 'cancelado').order('id', { ascending: true }))
      if (seriesError) return { ok: false, reason: 'update_failed' }
      siblings.push(...(rows ?? []))
    }
  }
  if (!anchors.length) {
    await clearCardChoiceSlot(args.supabase, args.phone, args.organizationId)
    return { ok: false, reason: 'target_gone' }
  }
  const draft = planCardLink({ anchors, siblings, card })
  const moving = new Set([...anchors, ...siblings].map((row) => row.id))
  const paidMonths = new Set<string>()
  if (draft.months.length) {
    const { data: paidRows, error } = await fetchAllRows<{ id: string; billing_month: string }>(() => args.supabase.from('contas_pagar')
      .select('id, billing_month').eq('organization_id', args.organizationId).eq('credit_card_id', card.id)
      .in('billing_month', draft.months).eq('status', 'pago').order('id', { ascending: true }))
    if (error) return { ok: false, reason: 'update_failed' }
    for (const row of paidRows ?? []) if (!moving.has(row.id)) paidMonths.add(row.billing_month)
  }
  const planned = paidMonths.size ? planCardLink({ anchors, siblings, card, paidMonths }) : draft
  // Não liga metade do lote quando uma fatura de destino já está paga.
  if (planned.skipped.size) return { ok: false, reason: 'invoice_paid' }
  const entries = new Map<string, Record<string, unknown>>()
  for (const anchor of anchors) {
    const changes = planned.anchors.get(anchor.id)
    if (changes) entries.set(anchor.id, { operation: 'update', target_id: anchor.id, target_table: 'contas_pagar', expected_updated_at: anchor.updated_at, changes })
  }
  for (const sibling of planned.siblings) if (!entries.has(sibling.id)) {
    entries.set(sibling.id, { operation: 'update', target_id: sibling.id, target_table: 'contas_pagar', expected_updated_at: null, changes: sibling.changes })
  }
  if (!entries.size) return { ok: false, reason: 'update_failed' }
  const { data, error } = await args.supabase.rpc('commit_whatsapp_financial_turn', {
    p_organization_id: args.organizationId, p_user_id: anchors[0].user_id, p_entries: [...entries.values()],
  })
  if (error || Number(data?.persisted_rows) !== entries.size) {
    console.warn('[card_choice_update_failed]', JSON.stringify({ error: error?.message ?? 'affected_rows_mismatch' }))
    return { ok: false, reason: 'update_failed' }
  }
  const updated = entries.size
  const linkedEntries = planned.anchors.size
  await clearCardChoiceSlot(args.supabase, args.phone, args.organizationId)
  return {
    ok: true,
    outcome: 'linked',
    card_name: String(card.name),
    description: slot.description,
    rows: updated,
    entries: linkedEntries,
  }
}
