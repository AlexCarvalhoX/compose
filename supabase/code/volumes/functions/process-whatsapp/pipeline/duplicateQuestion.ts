// deno-lint-ignore-file no-explicit-any
/**
 * Move I.42 — Possível repetição vira PERGUNTA, nunca recusa muda.
 *
 * Incidente 05/11/2026 (Henrique, trace ea61af40): a IA viu um Pix igual já
 * anotado de manhã e respondeu "não vou duplicar" — sem saída se fosse um
 * segundo pagamento.
 *
 * Mesma mecânica do cartão e da escolha de status: o dinheiro é gravado
 * primeiro (nunca espera pergunta); a IA aponta o lançamento parecido pelo
 * ÍNDICE de <LANCAMENTOS_RECENTES> (`possible_duplicate_of`); o código só
 * confere que o índice existe e monta a pergunta com os fatos do banco.
 * O número respondido é ÍNDICE resolvido por código.
 *
 * Toda copy deste fluxo mora aqui (o pipeline não fala).
 */

import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'

export const DUPLICATE_CHOICE_TTL_MS = 60 * 60_000
export const DUPLICATE_OPTION_SAME = 'possible_duplicate:same'
export const DUPLICATE_OPTION_NEW = 'possible_duplicate:new'

export interface DuplicateChoiceSlot {
  kind: 'possible_duplicate'
  created_at: string
  numbered: true
  organization_id: string
  /** Lançamento que ACABOU de ser gravado (o que sai se for repetição). */
  new_entry: { id: string; table: 'contas_pagar' | 'contas_receber'; description: string | null }
  /** Lançamento anterior parecido (fica sempre). */
  previous_entry: { id: string; description: string | null }
  options: Array<{ option_id: string; index: number; label: string; answer_words: string[] }>
}

function brl(n: number): string {
  return `R$ ${Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** "hoje às 10h31", "ontem às 09h05" ou "em 03/11". Hora em BRT. */
export function whenLabel(createdAt: string | null, now: Date = new Date()): string {
  if (!createdAt) return ''
  const d = new Date(createdAt)
  if (!Number.isFinite(d.getTime())) return ''
  const brt = (x: Date) => new Date(x.getTime() - 3 * 3600_000)
  const day = (x: Date) => brt(x).toISOString().slice(0, 10)
  const hh = String(brt(d).getUTCHours()).padStart(2, '0')
  const mm = String(brt(d).getUTCMinutes()).padStart(2, '0')
  if (day(d) === day(now)) return `hoje às ${hh}h${mm}`
  if (day(d) === day(new Date(now.getTime() - 86400_000))) return `ontem às ${hh}h${mm}`
  const [, m, dd] = day(d).split('-')
  return `em ${dd}/${m}`
}

export function buildDuplicateQuestion(args: {
  organizationId: string
  previous: { id: string; description: string | null; amount: number; created_at: string | null; category?: string | null; subcategory?: string | null }
  created: { id: string; table: 'contas_pagar' | 'contas_receber'; description: string | null }
  now?: Date
}): { text: string; slot: DuplicateChoiceSlot } {
  const name = args.previous.description?.trim() || 'um lançamento'
  const when = whenLabel(args.previous.created_at, args.now)
  const options = [
    { option_id: DUPLICATE_OPTION_SAME, index: 1, label: '1️⃣ *É o mesmo* — apaga este que acabei de anotar', answer_words: ['mesmo', 'igual', 'repetido', 'apaga'] },
    { option_id: DUPLICATE_OPTION_NEW, index: 2, label: '2️⃣ *Foi outro* — deixa os dois', answer_words: ['outro', 'novo', 'dois', 'mantém', 'deixa'] },
  ]
  return {
    text: [
      '',
      '',
      `🔁 _Esse parece com um que já estava anotado: *${name}* · ${brl(args.previous.amount)}${when ? `, ${when}` : ''}._`,
      'É o mesmo ou foi outro pagamento?',
      options.map((o) => o.label).join('\n'),
    ].join('\n'),
    slot: {
      kind: 'possible_duplicate',
      created_at: (args.now ?? new Date()).toISOString(),
      numbered: true,
      organization_id: args.organizationId,
      new_entry: args.created,
      previous_entry: { id: args.previous.id, description: args.previous.description },
      options,
    },
  }
}

export async function persistDuplicateQuestion(supabase: any, phone: string, organizationId: string, slot: DuplicateChoiceSlot) {
  await writePendingQuestion(supabase, phone, organizationId, 'possible_duplicate', slot)
}

export async function loadDuplicateSlot(supabase: any, phone: string): Promise<DuplicateChoiceSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.possible_duplicate as DuplicateChoiceSlot | undefined
  if (!slot || slot.kind !== 'possible_duplicate') return null
  const age = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(age) || age > DUPLICATE_CHOICE_TTL_MS) return null
  return slot
}

/** Número dito → opção. Indexação, nunca interpretação. */
export function resolveDuplicateByNumber(slot: DuplicateChoiceSlot, message: string) {
  const raw = String(message ?? '').replace(/[\u0030-\u0039]\uFE0F?\u20E3/g, (m) => m[0]).trim().toLowerCase()
  const match = raw.match(/^(?:op(?:ç|c)(?:ão|ao)\s*)?(\d{1,2})[.)°º]?$/)
  if (!match) return null
  return slot.options.find((o) => o.index === Number(match[1])) ?? null
}

async function clearSlot(supabase: any, phone: string, organizationId: string) {
  const state = await readState(supabase, phone)
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object') ? { ...state.menu_payload } : {}
  delete payload.possible_duplicate
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}

export type DuplicateApplied =
  | { ok: true; outcome: 'removed' | 'kept'; description: string | null; previous: string | null }
  | { ok: false; reason: 'expired' | 'unknown_option' | 'cancel_failed' }

export async function applyDuplicateChoice(args: {
  supabase: any; phone: string; organizationId: string; userId: string | null; optionId: string
}): Promise<DuplicateApplied> {
  const slot = await loadDuplicateSlot(args.supabase, args.phone)
  if (!slot) return { ok: false, reason: 'expired' }
  if (args.optionId === DUPLICATE_OPTION_NEW) {
    await clearSlot(args.supabase, args.phone, args.organizationId)
    return { ok: true, outcome: 'kept', description: slot.new_entry.description, previous: slot.previous_entry.description }
  }
  if (args.optionId !== DUPLICATE_OPTION_SAME) return { ok: false, reason: 'unknown_option' }
  // Cancelamento pela MESMA porta atômica do WhatsApp (auditoria incluída).
  const { data, error } = await args.supabase.rpc('commit_whatsapp_financial_turn', {
    p_organization_id: slot.organization_id || args.organizationId,
    p_user_id: args.userId,
    p_entries: [{ operation: 'cancel', target_id: slot.new_entry.id, target_table: slot.new_entry.table, expected_updated_at: null, changes: {} }],
  })
  // Regra 4: sem linha cancelada não há "apaguei".
  if (error || Number(data?.persisted_rows ?? 0) < 1) {
    console.warn('[duplicate_cancel_failed]', String(error?.message ?? 'no_rows'))
    return { ok: false, reason: 'cancel_failed' }
  }
  console.info('[duplicate_cancelled]', JSON.stringify({ entry_id: slot.new_entry.id, result: data ?? null }))
  await clearSlot(args.supabase, args.phone, args.organizationId)
  return { ok: true, outcome: 'removed', description: slot.new_entry.description, previous: slot.previous_entry.description }
}

export function duplicateAppliedNotice(a: DuplicateApplied): string {
  if (!a.ok) {
    if (a.reason === 'cancel_failed') return 'Não consegui apagar o repetido agora. 😕 Me diz "apaga o último lançamento" que eu tento de novo.'
    return 'Essa pergunta já expirou aqui do meu lado. Se ficou repetido, me diz "apaga o último lançamento" que eu resolvo. 🙂'
  }
  if (a.outcome === 'removed') {
    return `👍 Combinado — apaguei o repetido e ficou só o anterior${a.previous ? ` (*${a.previous}*)` : ''}.`
  }
  return '👍 Combinado — ficam os dois lançamentos.'
}
