/**
 * Matriz declarativa do Lovecycle multi-camada.
 *
 * Cada momento orquestrado decide aqui:
 *   - quais canais usa (in-app, WhatsApp, email)
 *   - quanto depois do trigger cada camada deve sair (delay_minutes)
 *
 * Princípio editorial:
 *   - Big moments (wrapped, dream, debt, farewell): 3 camadas escalonadas.
 *     A in-app abre o cinema; o WhatsApp deixa a marca pessoal; o email
 *     é o "guardado" formal D+1.
 *   - Reunion/farewell: usuário pode não estar no app — começam pelo WhatsApp
 *     e usam email como segunda chance.
 *   - Streaks e micro-wins: leves, não invadem outros canais sem motivo.
 *
 * Esta é a fonte da verdade. O orchestrator NUNCA decide por conta própria
 * quais canais disparar — sempre lê daqui.
 */

import type { MomentType } from './types.ts'

export type LifecycleChannelKind = 'inapp' | 'whatsapp' | 'email' | 'push'

export interface ChannelSpec {
  channel: LifecycleChannelKind
  delay_minutes: number
  /**
   * Se true, esta camada NÃO é entregue caso outro canal-irmão (mesmo
   * parent_event_id) já tenha sido enviado com sucesso há menos do que
   * `delay_minutes`. Útil para evitar barulho duplicado em momentos leves.
   * Para wrapped/farewell deixamos false: queremos a redundância.
   */
  respect_sibling_success?: boolean
}

export const LIFECYCLE_MATRIX: Record<MomentType, ChannelSpec[]> = {
  wrapped_anniversary: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'email', delay_minutes: 24 * 60 }, // resgate D+1 com link Wrapped (sem dedupe — queremos guardado)
  ],

  dream_realized: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
    { channel: 'whatsapp', delay_minutes: 5 },     // deixa o usuário "sentir" o modal antes
    { channel: 'email', delay_minutes: 24 * 60, respect_sibling_success: true },
  ],

  debt_cleared: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
    { channel: 'whatsapp', delay_minutes: 5 },
    { channel: 'email', delay_minutes: 24 * 60, respect_sibling_success: true },
  ],

  user_birthday: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    // sem email — aniversário é íntimo, não burocrático
  ],

  reunion_30d: [
    { channel: 'push', delay_minutes: 0 },         // reengagement em massa com deeplink
    { channel: 'whatsapp', delay_minutes: 0 },     // sem in-app — usuário não tá no app
    { channel: 'email', delay_minutes: 48 * 60 },  // segunda chance D+2 caso WA falhe
  ],

  farewell_30d: [
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'email', delay_minutes: 24 * 60 },  // backup canônico — janela única, não pode falhar
  ],

  micro_win_week: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
  ],

  streak_7d: [
    { channel: 'inapp', delay_minutes: 0 },
  ],

  streak_21d: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
  ],

  streak_30d: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
  ],

  streak_90d: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'email', delay_minutes: 24 * 60 },
  ],

  // Cancelamento real: 3 camadas imediatas. Sem delay porque o usuário acabou
  // de tomar a decisão — silêncio assim depois de cancelar parece bug. Email
  // também imediato (não +24h) porque é o "guardado" canônico da despedida
  // com link do Wrapped final + export.
  farewell_immediate: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'email', delay_minutes: 0 },
  ],

  // ─── Régua de boas-vindas e ativação (primeiros 14 dias) ─────────────────
  // welcome_d0: in-app primeiro (toast no app), WhatsApp 2min depois pra
  // o usuário sentir o app antes da mensagem chegar. Sem email — primeiro
  // toque é íntimo, não burocrático.
  welcome_d0: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 2 },
    { channel: 'whatsapp', delay_minutes: 2 },
  ],

  // tour_d1: usuário não voltou em 24h. Push primeiro (mais rápido e alcança
  // quem não tem WA vinculado); WA como fallback 5min depois só se push falhar.
  tour_d1: [
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 5, respect_sibling_success: true },
  ],

  // first_register_celebration: disparado inline no próprio recibo do
  // process-whatsapp. NÃO orquestramos canal — entra na matriz só pra
  // satisfazer invariantes. delay 0, canal único.
  first_register_celebration: [
    { channel: 'whatsapp', delay_minutes: 0 },
  ],

  // discover_dreams_d3: usuário ativo (≥3 lançamentos), convite caloroso.
  // In-app + WA com 5min entre eles, mesmo padrão de momentos importantes.
  discover_dreams_d3: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
    { channel: 'whatsapp', delay_minutes: 5 },
  ],

  // onboarding_d2_value_tip: dica leve de foto/áudio. WA primeiro, push só se WA falhar.
  onboarding_d2_value_tip: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5, respect_sibling_success: true },
  ],

  // onboarding_d7_summary: primeiro raio-x. In-app guarda; WA entrega; push só se WA falhar.
  onboarding_d7_summary: [
    { channel: 'inapp', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5, respect_sibling_success: true },
  ],

  bill_due_invite: [{ channel: 'whatsapp', delay_minutes: 0 }],
  app_invite_d3: [{ channel: 'whatsapp', delay_minutes: 0 }],

  // inactivity_d3: toque levíssimo. WA primeiro; push só se WA falhar.
  inactivity_d3: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5, respect_sibling_success: true },
  ],

  // inactivity_d7: 7 dias sem registrar. Push primeiro; WA como fallback.
  inactivity_d7: [
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 5, respect_sibling_success: true },
  ],

  // signup_no_org: cadastrou mas abandonou o wizard antes de criar organização.
  // WhatsApp primeiro (só para quem já confirmou o número); push/email só se não entregou.
  signup_no_org: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5, respect_sibling_success: true },
    { channel: 'email', delay_minutes: 60, respect_sibling_success: true },
  ],

  // inactivity_d14: última batida antes de cair em reunion_30d. WA + email D+1.
  inactivity_d14: [
    { channel: 'push', delay_minutes: 0 },
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'email', delay_minutes: 24 * 60 },
  ],

  // ─── Régua de cobrança: checkout abandonado ─────────────────────────────
  // Detector enfileira o moment certo (6h/24h/72h) com base na idade do
  // customer Stripe. Cada moment tem 1 canal só pra cadência ficar limpa.
  checkout_abandoned_6h: [
    { channel: 'email', delay_minutes: 0 },
  ],
  checkout_abandoned_24h: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
  ],
  checkout_abandoned_72h: [
    { channel: 'email', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
  ],

  // ─── Régua de cobrança: trial expirado sem pagamento ────────────────────
  // Detector idêntico ao de checkout, mas para quem NUNCA criou customer
  // Stripe (ou seja, nunca clicou em "Assinar").
  trial_expired_d1: [
    { channel: 'email', delay_minutes: 0 },
  ],
  trial_expired_d3: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
  ],
  trial_expired_d7: [
    { channel: 'email', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
  ],
  // Aviso ANTES do fim: a pessoa sabe quando e o que muda.
  trial_ending_d2: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
  ],
  trial_ending_d0: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
  ],
  access_ended_explained: [
    { channel: 'whatsapp', delay_minutes: 0 },
  ],
  expired_trial_winback: [
    { channel: 'whatsapp', delay_minutes: 0 },
  ],

  // ─── Programa de Indicação ────────────────────────────────────────────────
  // referral_nudge: WhatsApp (2 mensagens em sequência) + push abrindo o cartão.
  referral_nudge: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 5 },
  ],
  // Retorno imediato quando amigo se cadastra pelo link ou quando prêmio libera.
  referral_signed_up: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
  ],
  referral_converted: [
    { channel: 'whatsapp', delay_minutes: 0 },
    { channel: 'push', delay_minutes: 0 },
  ],
  // Trilha "Descubra a Axia": 1 dica leve por WhatsApp (flag feature_discovery_enabled)
  feature_discovery: [
    { channel: 'whatsapp', delay_minutes: 0 },
  ],
}

/** Mapeia moment_type → nome do template transacional (lifecycle-*). */
export const LIFECYCLE_EMAIL_TEMPLATE: Partial<Record<MomentType, string>> = {
  wrapped_anniversary: 'lifecycle-wrapped-anniversary',
  dream_realized: 'lifecycle-dream-realized',
  debt_cleared: 'lifecycle-debt-cleared',
  reunion_30d: 'lifecycle-reunion',
  farewell_30d: 'lifecycle-farewell',
  farewell_immediate: 'lifecycle-farewell-immediate',
  streak_90d: 'lifecycle-streak-90d',
  // Régua de boas-vindas — só o último toque tem fallback de email.
  inactivity_d14: 'lifecycle-inactivity-d14',
  // signup_no_org: e-mail para quem parou antes do espaço (com ou sem WhatsApp).
  signup_no_org: 'lifecycle-signup-no-org',
  // Régua de cobrança
  checkout_abandoned_6h: 'lifecycle-checkout-abandoned-reminder',
  checkout_abandoned_72h: 'lifecycle-checkout-abandoned-final',
  trial_expired_d1: 'lifecycle-trial-expired-reminder',
  trial_expired_d7: 'lifecycle-trial-expired-final',
}
