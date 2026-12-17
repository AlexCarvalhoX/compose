// deno-lint-ignore-file no-explicit-any
/**
 * Resolução de status de lançamento vindo do WhatsApp.
 *
 * Regra (03/08/2026 — decisão de produto):
 *   A preferência da organização é ABSOLUTA. Nada flipa o status:
 *     • inferência da IA ("caiu", "recebi", "paguei") → ignorada
 *     • pedido literal do usuário ("marca como pago") → também NÃO atendido
 *   A configuração no painel é a única fonte de verdade. Quando há conflito,
 *   a Axia avisa e ensina onde muda — nunca obedece em silêncio nem recusa
 *   seco.
 *
 * Motivação: o usuário configurou "pendente" no painel e mesmo assim os
 * lançamentos entravam como pagos porque a inferência da IA vencia a
 * preferência (trace 3f15c2ec).
 */

import { getWaStatusDefault } from './waStatusDefault.ts'
import { claimNotice } from './noticeMemory.ts'
import { readStatusDecision } from './statusDecision.ts'
import { todayBRT } from '../dateUtils.ts'

export interface StatusResolution {
  /** Status final que será persistido. */
  markPaid: boolean
  /** Houve pedido de "pago" que a preferência derrubou? */
  conflict: boolean
  /** Origem do pedido derrubado — só quando `conflict`. */
  conflictSource: 'ai_inference' | null
  /** Preferência lida (ou fallback). */
  preference: 'pago' | 'pendente'
}

/**
 * @param eligible false quando a semântica de "pago" não existe (parcelado,
 *                 cartão de crédito) — nesses casos nunca marca pago e nunca
 *                 há conflito a comunicar.
 */
export async function resolveWaStatus(
  supabase: any,
  organization_id: string,
  direction: 'expense' | 'income',
  intentAsksPaid: boolean,
  eligible: boolean,
  dueDate?: string | null,
): Promise<StatusResolution & { futureDue: boolean }> {
  let preference: 'pago' | 'pendente' = 'pago'
  try {
    preference = await getWaStatusDefault(supabase, organization_id, direction)
  } catch (err) {
    console.warn(
      `[wa_status_default_${direction}_fallback]`,
      String((err as any)?.message ?? err),
    )
  }

  // Move I.34 — fato de calendário: nada que vence depois de hoje nasce pago.
  // A preferência só decide quando a pessoa não disse e a data já chegou.
  const futureDue = isFutureDue(dueDate)

  if (!eligible || futureDue) {
    if (futureDue) {
      console.info('[wa_status_future_due_pending]', JSON.stringify({ organization_id, direction, dueDate }))
    }
    return { markPaid: false, conflict: false, conflictSource: null, preference, futureDue }
  }

  const markPaid = preference === 'pago'
  const conflict = intentAsksPaid && preference === 'pendente'

  if (conflict) {
    console.info(
      '[wa_status_pref_overrode_request]',
      JSON.stringify({ organization_id, direction, source: 'ai_inference', preference }),
    )
  }

  return {
    markPaid,
    conflict,
    conflictSource: conflict ? 'ai_inference' : null,
    preference,
    futureDue,
  }
}

/** Vencimento estritamente depois de hoje (BRT). Data inválida = não futura. */
export function isFutureDue(dueDate: string | null | undefined, today: string = todayBRT()): boolean {
  if (!dueDate || !/^\d{4}-\d{2}-\d{2}/.test(dueDate)) return false
  return dueDate.slice(0, 10) > today
}

// ─── Aviso ao usuário (cadência durável — Moves A.1 e A.6) ────────────────

const SETTINGS_URL = 'app-axia.com.br/configuracoes?tab=whatsapp'

/**
 * Move A.6 — a lição de status é da PESSOA, não do espaço.
 *
 * Janela de 30 dias e teto de UMA entrega na vida por telefone. A chave
 * carrega o valor ensinado (`status_pref:<direção>:<pago|pendente>`), então
 * ela só reabre se a preferência realmente mudar de valor — aí o fato é novo.
 * Antes disso, quem tinha espaço pessoal e espaço empresa ouvia a mesma frase
 * uma vez por espaço (04/09/2026, telefone 5551 8309-0180).
 */
const NOTICE_TTL_SECONDS = 30 * 24 * 60 * 60
const NOTICE_MAX_LIFETIME = 1

const statusNoticeKey = (
  direction: 'expense' | 'income',
  preference: 'pago' | 'pendente',
) => `status_pref:${direction}:${preference}`

/**
 * Rodapé anexado ao recibo quando o pedido de "pago" foi derrubado pela
 * preferência. String vazia quando a pessoa já foi avisada na janela — a
 * cadência é fato durável (`whatsapp_user_facts`), nunca `Map` em memória:
 * o isolate morre, a escolha do usuário não.
 */
export async function buildStatusPreferenceNotice(
  supabase: any,
  args: {
    organization_id: string | null | undefined
    phone: string | null | undefined
    direction: 'expense' | 'income'
  },
): Promise<string> {
  const allowed = await claimNotice(supabase, {
    organization_id: String(args.organization_id ?? ''),
    phone: String(args.phone ?? ''),
    // Conflito só existe quando a preferência é 'pendente' — mesma chave da
    // dica educativa daquele valor: são o mesmo fato, falam uma vez só.
    key: statusNoticeKey(args.direction, 'pendente'),
    ttlSeconds: NOTICE_TTL_SECONDS,
    maxLifetime: NOTICE_MAX_LIFETIME,
    scope: 'phone',
  })
  if (!allowed) return ''

  const tipo = args.direction === 'income' ? 'receitas' : 'despesas'
  return [
    '',
    `💡 Registrei como *pendente* — é assim que sua organização está configurada pras ${tipo} do WhatsApp. Eu não mudo essa regra por aqui.`,
    '',
    'Pra entrar já como *pago*, é só ajustar em:',
    `👉 *${SETTINGS_URL}*`,
  ].join('\n')
}


/**
 * Dica educativa de status (Moves A.5 e A.6) — MESMA trava do aviso de
 * conflito acima: conflito e educação são o mesmo fato ("é assim que sua
 * organização grava") e nunca aparecem duas vezes.
 *
 * Substitui `statusPreferenceHint.ts` (removido): lá a trava era
 * `profiles.wa_preference_hint_sent_at`, invisível para a trava daqui — e o
 * recibo mostrava as duas copies juntas (04/09/2026).
 */
export async function buildStatusEducationHint(
  supabase: any,
  args: {
    organization_id: string | null | undefined
    phone: string | null | undefined
    direction: 'expense' | 'income'
  },
): Promise<string> {
  // Decisão consciente do espaço (tela, app ou WhatsApp) dispensa a aula: a
  // pessoa não precisa ouvir "é assim que entram" sobre algo que a própria
  // empresa escolheu. O status já aparece na linha do lançamento.
  const decision = await readStatusDecision(supabase, args.organization_id)
  if (decision.decided) return ''

  let preference: 'pago' | 'pendente' = 'pago'
  try {
    preference = await getWaStatusDefault(
      supabase,
      String(args.organization_id ?? ''),
      args.direction,
    )
  } catch (err) {
    console.warn(
      `[wa_status_default_${args.direction}_fallback]`,
      String((err as any)?.message ?? err),
    )
  }

  const allowed = await claimNotice(supabase, {
    organization_id: String(args.organization_id ?? ''),
    phone: String(args.phone ?? ''),
    key: statusNoticeKey(args.direction, preference),
    ttlSeconds: NOTICE_TTL_SECONDS,
    maxLifetime: NOTICE_MAX_LIFETIME,
    scope: 'phone',
  })
  if (!allowed) return ''

  // Move I.34/3b — a pessoa não escolhe "configuração", escolhe o que
  // acontece depois: saldo, lembrete e baixa. Sem isso ela não entende o
  // efeito no futuro (pedido do Alex, 02/11/2026).
  const pago = args.direction === 'income' ? 'recebido' : 'pago'
  const sai = args.direction === 'income' ? 'entra no seu saldo' : 'sai do seu saldo'
  return preference === 'pendente'
    ? [
      '',
      `💡 Quando você não diz se já foi ${pago}, eu anoto como *a ${args.direction === 'income' ? 'receber' : 'pagar'}*. Isso quer dizer:`,
      `▫️ ainda não ${sai} — só quando você der baixa;`,
      '▫️ eu te aviso na véspera e no dia do vencimento.',
      '',
      `Se você costuma me mandar o que já foi ${pago}, mude o padrão em um toque:`,
      `👉 *${SETTINGS_URL}*`,
    ].join('\n')
    : [
      '',
      `💡 Quando você não diz nada, eu anoto como *${pago}*. Isso quer dizer:`,
      `▫️ já ${sai} hoje;`,
      '▫️ não te mando lembrete desse lançamento.',
      `Conta com data futura (ex.: _aluguel 650 dia 21_) sempre entra como *a ${args.direction === 'income' ? 'receber' : 'pagar'}*, com aviso.`,
      '',
      `Se você costuma me mandar contas que ainda vai pagar, mude o padrão em um toque:`,
      `👉 *${SETTINGS_URL}*`,
    ].join('\n')
}
