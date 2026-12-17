/**
 * Disputa de classificação DECLARADA pelo modelo — o que substitui o desempate
 * por segunda chamada (`subcategoryTiebreak.ts`, removido em 12/08/2026).
 *
 * A regra da casa: o código não escolhe conteúdo. Quando o modelo hesita entre
 * duas ou mais opções do catálogo, ele NÃO fecha com confiança baixa e o código
 * NÃO chama outro modelo pra desempatar (era a mesma informação, outro custo).
 * Ele declara a disputa com os ids reais do catálogo, o lançamento é gravado
 * (dinheiro nunca espera pergunta) e o recibo traz um menu numerado.
 *
 * O número respondido é resolvido por ÍNDICE (código), igual ao menu de cartão.
 */

import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'

export const SUBCATEGORY_CHOICE_OPTION_PREFIX = 'subcategory_choice:'
export const SUBCATEGORY_CHOICE_KEEP_OPTION = 'subcategory_choice:keep'
export const SUBCATEGORY_CHOICE_TTL_MS = 60 * 60_000
const MAX_OPTIONS = 4

const DIGIT_EMOJI = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣']

export interface SubcategoryChoiceOption {
  option_id: string
  index: number
  label: string
  category: string | null
  subcategory: string | null
}

export interface SubcategoryChoiceSlot {
  kind: 'subcategory_choice'
  created_at: string
  numbered: true
  target_id: string
  target_table: 'contas_pagar' | 'contas_receber'
  description: string | null
  options: SubcategoryChoiceOption[]
}

/**
 * Monta a pergunta a partir dos ids que o MODELO declarou em disputa.
 * Sem ids válidos no catálogo do turno, devolve null — nada é inventado.
 */
export function buildClassificationDisputeQuestion(args: {
  disputeIds: string[]
  catalogIds: Record<string, { category: string; subcategory: string }>
  target: { id: string; table: 'contas_pagar' | 'contas_receber'; description?: string | null }
}): { text: string; slot: SubcategoryChoiceSlot } | null {
  const seen = new Set<string>()
  const pairs = (args.disputeIds ?? [])
    .map((raw) => String(raw ?? '').trim().toLowerCase())
    .map((id) => args.catalogIds?.[id])
    .filter((p): p is { category: string; subcategory: string } => !!p?.subcategory)
    .filter((p) => {
      const key = `${p.category}:${p.subcategory}`.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, MAX_OPTIONS)

  if (pairs.length < 2) return null

  const options: SubcategoryChoiceOption[] = pairs.map((pair, i) => ({
    option_id: `${SUBCATEGORY_CHOICE_OPTION_PREFIX}${pair.category}|${pair.subcategory}`,
    index: i + 1,
    label: `${DIGIT_EMOJI[i] ?? `${i + 1}.`} ${pair.category} › ${pair.subcategory}`,
    category: pair.category,
    subcategory: pair.subcategory,
  }))
  options.push({
    option_id: SUBCATEGORY_CHOICE_KEEP_OPTION,
    index: options.length + 1,
    label: `${DIGIT_EMOJI[options.length] ?? `${options.length + 1}.`} Deixa como está`,
    category: null,
    subcategory: null,
  })

  const alvo = args.target.description?.trim()
  const header = alvo
    ? `🏷️ _Fiquei na dúvida em *${alvo}*. Onde ele encaixa melhor?_`
    : '🏷️ _Fiquei na dúvida na categoria desse. Onde ele encaixa melhor?_'

  return {
    text: `\n\n${header}\n${options.map((o) => o.label).join('\n')}\n\n_Responde pelo número que eu ajusto na hora._`,
    slot: {
      kind: 'subcategory_choice',
      created_at: new Date().toISOString(),
      numbered: true,
      target_id: args.target.id,
      target_table: args.target.table,
      description: args.target.description ?? null,
      options,
    },
  }
}

export async function persistClassificationDisputeQuestion(
  supabase: any,
  phone: string,
  organizationId: string,
  slot: SubcategoryChoiceSlot,
): Promise<void> {
  await writePendingQuestion(supabase, phone, organizationId, 'subcategory_choice', slot)
}

export async function loadSubcategoryChoiceSlot(
  supabase: any,
  phone: string,
): Promise<SubcategoryChoiceSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.subcategory_choice as SubcategoryChoiceSlot | undefined
  if (!slot || slot.kind !== 'subcategory_choice') return null
  const ageMs = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(ageMs) || ageMs > SUBCATEGORY_CHOICE_TTL_MS) return null
  return slot
}

/** Número dito → opção. Indexação, nunca interpretação. */
export function resolveSubcategoryChoiceByNumber(
  slot: SubcategoryChoiceSlot,
  message: string,
): SubcategoryChoiceOption | null {
  const raw = String(message ?? '')
    .replace(/[\u0030-\u0039]\uFE0F?\u20E3/g, (m) => m[0])
    .trim()
    .toLowerCase()
  const match = raw.match(/^(?:op(?:ç|c)(?:ão|ao)\s*)?(\d{1,2})[.)°º]?$/)
  if (!match) return null
  const wanted = Number(match[1])
  return slot.options.find((o) => o.index === wanted) ?? null
}

async function clearSlot(supabase: any, phone: string, organizationId: string): Promise<void> {
  const state = await readState(supabase, phone)
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object')
    ? { ...state.menu_payload as Record<string, unknown> }
    : {}
  delete payload.subcategory_choice
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}

export async function applySubcategoryChoice(args: {
  supabase: any
  organizationId: string
  phone: string
  optionId: string
}): Promise<
  | { ok: true; outcome: 'applied'; category: string; subcategory: string; description: string | null }
  | { ok: true; outcome: 'kept'; description: string | null }
  | { ok: false; reason: 'expired' | 'unknown_option' | 'update_failed' }
> {
  const slot = await loadSubcategoryChoiceSlot(args.supabase, args.phone)
  if (!slot) return { ok: false, reason: 'expired' }
  const option = slot.options.find((o) => o.option_id === args.optionId)
  if (!option) return { ok: false, reason: 'unknown_option' }

  if (!option.category || !option.subcategory) {
    await clearSlot(args.supabase, args.phone, args.organizationId)
    return { ok: true, outcome: 'kept', description: slot.description }
  }

  const { data: affected, error } = await args.supabase
    .from(slot.target_table)
    .update({ categoria: option.category, subcategoria: option.subcategory })
    .eq('id', slot.target_id)
    .eq('organization_id', args.organizationId)
    .select('id')
  if (error || !Array.isArray(affected) || affected.length === 0) {
    console.warn('[subcategory_choice_update_failed]', JSON.stringify({
      id: slot.target_id,
      error: error?.message ?? 'no_rows',
    }))
    return { ok: false, reason: 'update_failed' }
  }

  await clearSlot(args.supabase, args.phone, args.organizationId)
  return {
    ok: true,
    outcome: 'applied',
    category: option.category,
    subcategory: option.subcategory,
    description: slot.description,
  }
}
