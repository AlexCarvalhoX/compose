// deno-lint-ignore-file no-explicit-any
/**
 * Pergunta ÚNICA do primeiro lançamento de um espaço de empresa: o lançamento
 * entra pendente (pra acompanhar vencimento) ou já baixado?
 *
 * Mesma mecânica do menu de cartão e da disputa de categoria: o dinheiro é
 * gravado primeiro (nunca espera pergunta), o menu é numerado e o número
 * respondido é resolvido por ÍNDICE no código — nunca interpretado pela IA.
 *
 * A resposta grava a decisão do ESPAÇO com o nome de quem respondeu
 * (`set_wa_status_preference` com origem 'whatsapp'), então a pergunta não
 * volta: `readStatusDecision` passa a dizer `decided: true`.
 */

import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'

export const STATUS_DECISION_TTL_MS = 24 * 60 * 60_000

export interface StatusDecisionOption {
  option_id: 'status_decision:pending' | 'status_decision:paid'
  index: number
  label: string
  value: 'pending' | 'paid'
}

export interface StatusDecisionSlot {
  kind: 'status_decision'
  created_at: string
  numbered: true
  organization_id: string
  options: StatusDecisionOption[]
}

const OPTIONS: StatusDecisionOption[] = [
  {
    option_id: 'status_decision:pending',
    index: 1,
    label: '1️⃣ *Acompanhar vencimento* — entra em aberto e eu aviso antes de vencer',
    value: 'pending',
  },
  {
    option_id: 'status_decision:paid',
    index: 2,
    label: '2️⃣ *Já dar como pago* — entra baixado, sem aviso de vencimento',
    value: 'paid',
  },
]

export function buildStatusDecisionQuestion(organization_id: string): { text: string; slot: StatusDecisionSlot } {
  return {
    text: [
      '',
      '',
      '⚙️ _Antes que isso vire rotina: como a empresa quer que os lançamentos entrem por aqui?_',
      OPTIONS.map((o) => o.label).join('\n'),
      '',
      '_Responde pelo número. Vale pra todo mundo do espaço e dá pra mudar depois nas configurações._',
    ].join('\n'),
    slot: {
      kind: 'status_decision',
      created_at: new Date().toISOString(),
      numbered: true,
      organization_id,
      options: OPTIONS,
    },
  }
}

/**
 * Fala da escolha guardada. Mora aqui, junto da pergunta: o pipeline não
 * escreve copy (plano mestre — `unified-pipeline.ts` não fala).
 */
export function statusDecisionSavedNotice(value: 'pending' | 'paid'): string {
  const fato = value === 'pending'
    ? 'os lançamentos da empresa entram *em aberto* e eu aviso antes de vencer'
    : 'os lançamentos da empresa entram *já baixados*, sem aviso de vencimento'
  return [
    `⚙️ Fechado: ${fato}.`,
    '',
    'Vale pra todo mundo do espaço — quem quiser mudar, muda nas configurações do WhatsApp e fica registrado quem mudou.',
  ].join('\n')
}

/** Fala honesta quando a escolha não pôde ser guardada. */
export function statusDecisionFailureNotice(
  reason: 'expired' | 'unknown_option' | 'save_failed',
): string {
  if (reason === 'save_failed') {
    return 'Não consegui guardar essa escolha agora. Tenta de novo em instantes — ou define nas configurações do WhatsApp.'
  }
  return 'Essa escolha já expirou aqui do meu lado. Dá pra definir isso a qualquer hora nas configurações do WhatsApp. 🙂'
}

export async function persistStatusDecisionQuestion(
  supabase: any,
  phone: string,
  organizationId: string,
  slot: StatusDecisionSlot,
): Promise<void> {
  await writePendingQuestion(supabase, phone, organizationId, 'status_decision', slot)
}

export async function loadStatusDecisionSlot(
  supabase: any,
  phone: string,
): Promise<StatusDecisionSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.status_decision as StatusDecisionSlot | undefined
  if (!slot || slot.kind !== 'status_decision') return null
  const ageMs = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(ageMs) || ageMs > STATUS_DECISION_TTL_MS) return null
  return slot
}

/** Número dito → opção. Indexação, nunca interpretação. */
export function resolveStatusDecisionByNumber(
  slot: StatusDecisionSlot,
  message: string,
): StatusDecisionOption | null {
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
  delete payload.status_decision
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}

export async function applyStatusDecision(args: {
  supabase: any
  phone: string
  organizationId: string
  userId?: string | null
  optionId: string
}): Promise<
  | { ok: true; value: 'pending' | 'paid' }
  | { ok: false; reason: 'expired' | 'unknown_option' | 'save_failed' }
> {
  const slot = await loadStatusDecisionSlot(args.supabase, args.phone)
  if (!slot) return { ok: false, reason: 'expired' }
  const option = slot.options.find((o) => o.option_id === args.optionId)
  if (!option) return { ok: false, reason: 'unknown_option' }

  const { error } = await args.supabase.rpc('set_wa_status_preference', {
    p_scope: 'both',
    p_value: option.value,
    p_source: 'whatsapp',
    p_message_id: null,
    p_org_id: slot.organization_id || args.organizationId,
    p_actor_id: args.userId ?? null,
  })
  if (error) {
    console.warn('[status_decision_save_failed]', String(error?.message ?? error))
    return { ok: false, reason: 'save_failed' }
  }

  await clearSlot(args.supabase, args.phone, args.organizationId)
  return { ok: true, value: option.value }
}
