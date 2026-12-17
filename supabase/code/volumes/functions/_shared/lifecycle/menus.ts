/**
 * Mapeamento das opções numéricas das mensagens proativas do Lovecycle.
 *
 * Por que existe: as mensagens cinematográficas mostram "1️⃣ ... 2️⃣ ..." no
 * WhatsApp, mas o pipeline-v2 só resolve esses números se houver um
 * `last_menu` persistido em `whatsapp_conversation_state` (TTL 2h).
 * Sem esse menu, a resposta cai em `menu_numeric_no_context` ("menu expirou")
 * e dispara o invariante ORPHAN_MENU. Quebra exatamente o momento que
 * acabamos de construir.
 *
 * Aqui declaramos as opções de cada momento. O `lifecycle-orchestrator`
 * persiste via `recordLastMenu` logo após o envio bem-sucedido. As actions
 * são consumidas em `process-whatsapp/unified-pipeline.ts` via `menuReply.ts`.
 *
 * Convenção:
 *   - source = `lifecycle_${moment_type}` (ajuda observabilidade/debug)
 *   - actions começam com `lifecycle_` para isolar o namespace
 *   - sem CTA pesado em streaks (são puro reconhecimento)
 */

import type { MomentType } from './types.ts'
import { factValue, type MemoryFactsMap } from './memory.ts'

export interface LifecycleMenuOption {
  n: number
  action: string
  params?: Record<string, unknown>
  label?: string
}

export function buildLifecycleMenu(
  moment: MomentType,
  payload: any,
  facts: MemoryFactsMap,
): LifecycleMenuOption[] {
  switch (moment) {
    case 'dream_realized':
      return [
        { n: 1, action: 'lifecycle_open_new_dream', label: 'Sim, vamos' },
        { n: 2, action: 'lifecycle_savor', label: 'Curtir esse primeiro' },
      ]

    case 'debt_cleared': {
      // Opção só existe se o fato existir. Sem sonho ativo e sem outra série
      // em aberto, a mensagem termina sem menu (resposta livre).
      const dream = factValue(facts, 'active_dream')
      const nextSeries = payload?.next_series_label
        ? String(payload.next_series_label)
        : null
      const options: LifecycleMenuOption[] = []
      if (dream) {
        options.push({
          n: options.length + 1,
          action: 'lifecycle_save_to_dream',
          params: { dream },
          label: `Colocar a folga no ${dream}`,
        })
      }
      if (nextSeries) {
        options.push({
          n: options.length + 1,
          action: 'lifecycle_pay_next_debt',
          params: { series: nextSeries },
          label: `Ver ${nextSeries}`,
        })
      }
      return options
    }

    case 'micro_win_week': {
      const dream = factValue(facts, 'active_dream')
      return [
        {
          n: 1,
          action: 'lifecycle_save_to_dream',
          params: dream ? { dream } : {},
          label: dream ? `Guardar no ${dream}` : 'Guardar pra um sonho',
        },
        { n: 2, action: 'lifecycle_savor', label: 'Outra hora' },
      ]
    }

    // Streaks são reconhecimento puro — sem CTA numérico, nada a persistir.
    case 'streak_7d':
    case 'streak_21d':
    case 'streak_30d':
    case 'streak_90d':
      return []

    // ─── Régua de boas-vindas ──────────────────────────────────────────────
    // welcome_d0/tour_d1/inactivity/celebration: SEM menu numérico.
    // Resposta livre cai direto no Gemini da pipeline existente.
    case 'welcome_d0':
    case 'tour_d1':
    case 'first_register_celebration':
    case 'onboarding_d2_value_tip':
    case 'onboarding_d7_summary':
    case 'inactivity_d3':
    case 'bill_due_invite':
    case 'app_invite_d3':
    case 'inactivity_d7':
    case 'inactivity_d14':
      return []

    // discover_dreams_d3 tem 1️⃣/2️⃣ — reusa lifecycle_open_new_dream do
    // dream_realized (abre o caminho suportado no app, sem criar por aqui).
    case 'discover_dreams_d3':
      return [
      { n: 1, action: 'lifecycle_open_new_dream', label: 'Ver onde criar meu sonho' },
        { n: 2, action: 'lifecycle_savor', label: 'Outra hora' },
      ]

    // Régua de cobrança — SEM menu numérico. O CTA é o link de retomar
    // checkout (clicável). Resposta livre cai no Gemini.
    case 'checkout_abandoned_6h':
    case 'checkout_abandoned_24h':
    case 'checkout_abandoned_72h':
    case 'trial_expired_d1':
    case 'trial_expired_d3':
    case 'trial_expired_d7':
    case 'trial_ending_d2':
    case 'trial_ending_d0':
    case 'access_ended_explained':
    case 'expired_trial_winback':
    case 'referral_nudge':
    case 'referral_signed_up':
    case 'referral_converted':
      return []

    // Momentos futuros (wrapped, birthday, reunion, farewell) ainda não
    // têm template — quando entrarem, declaramos aqui também.
    default:
      return []
  }
}
