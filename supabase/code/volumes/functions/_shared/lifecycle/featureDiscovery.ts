/**
 * Trilha "Descubra a Axia" (`feature_discovery`) — motor factual.
 *
 * Ensina um recurso de cada vez pelo WhatsApp, começando pelos mais fortes.
 * Cada mensagem nasce de um FATO real (o que a pessoa ainda não usou no espaço),
 * nunca de um calendário fixo. Controlada pela flag `feature_discovery_enabled`
 * em `app_settings` (desligada até aprovação das prévias).
 */

export const FEATURE_DISCOVERY_SETTING_KEY = 'feature_discovery_enabled'
export const FEATURE_DISCOVERY_DAILY_CAP = 25
export const FEATURE_DISCOVERY_PAID_GAP_DAYS = 7
export const FEATURE_DISCOVERY_TRIAL_GAP_DAYS = 2
export const FEATURE_DISCOVERY_MAX_LIFETIME = 10

export type FeatureDiscoveryKey =
  | 'audio_multi'
  | 'photo_receipt'
  | 'agenda_reminders'
  | 'conversational_edit'
  | 'card_invoice_wa'
  | 'score_axia'
  | 'financial_queries'
  | 'goals_dreams'
  | 'category_budgets'
  | 'pdf_or_invite'

/** Ordem oficial (do mais forte para o mais avançado). */
export const FEATURE_DISCOVERY_ORDER: readonly FeatureDiscoveryKey[] = [
  'audio_multi',
  'photo_receipt',
  'agenda_reminders',
  'conversational_edit',
  'card_invoice_wa',
  'score_axia',
  'financial_queries',
  'goals_dreams',
  'category_budgets',
  'pdf_or_invite',
] as const

/** Versão curta para quem está no teste de 7 dias (top 3 recursos). */
export const FEATURE_DISCOVERY_TRIAL_ORDER: readonly FeatureDiscoveryKey[] = [
  'audio_multi',
  'photo_receipt',
  'agenda_reminders',
] as const

export interface FeatureUsageFacts {
  usedAudio: boolean
  usedPhoto: boolean
  hasCalendarEvent: boolean
  usedConversationalEdit: boolean
  hasCreditCard: boolean
  usedCardViaWa: boolean
  hasScoreSnapshot: boolean
  usedFinancialQuery: boolean
  hasGoal: boolean
  hasBudget: boolean
  usedPdfImport: boolean
  /** Quantidade de assentos ainda livres no plano (ex.: Casal com 1/2 ou Empresa com 1/3). */
  freeSeats: number
  /** Nome do espaço/família para contextualizar o convite. */
  isCoupleOrCompany: boolean
}

export function isFeatureDiscoveryEnabled(settingValue: unknown): boolean {
  if (settingValue === true) return true
  if (settingValue && typeof settingValue === 'object' && (settingValue as any).enabled === true) {
    return true
  }
  return false
}

/** Dia útil em BRT (segunda=1 .. sexta=5). */
export function isBusinessDayBRT(now: Date = new Date()): boolean {
  const brt = new Date(now.getTime() - 3 * 3600_000)
  const dow = brt.getUTCDay()
  return dow >= 1 && dow <= 5
}

/** Verifica se o recurso já foi usado (nunca ensinar o que a pessoa já faz). */
export function isFeatureAlreadyUsed(key: FeatureDiscoveryKey, f: FeatureUsageFacts): boolean {
  switch (key) {
    case 'audio_multi':
      return f.usedAudio
    case 'photo_receipt':
      return f.usedPhoto
    case 'agenda_reminders':
      return f.hasCalendarEvent
    case 'conversational_edit':
      return f.usedConversationalEdit
    case 'card_invoice_wa':
      // Só faz sentido ensinar cartão no WhatsApp se a pessoa já tem cartão cadastrado mas não usa no WA.
      return !f.hasCreditCard || f.usedCardViaWa
    case 'score_axia':
      // Ensina quando já existe leitura de Score Axia pronta para ver no painel.
      return !f.hasScoreSnapshot
    case 'financial_queries':
      return f.usedFinancialQuery
    case 'goals_dreams':
      return f.hasGoal
    case 'category_budgets':
      return f.hasBudget
    case 'pdf_or_invite':
      // Se tem vaga livre em Casal/Empresa, convida a trazer quem divide; senão ensina fatura PDF.
      if (f.isCoupleOrCompany && f.freeSeats > 0) return false
      return f.usedPdfImport
  }
}

export interface SelectNextFeatureInput {
  audience: 'paid' | 'trial'
  facts: FeatureUsageFacts
  sentFeatureKeys: readonly string[]
  lastFeatureTipAt: string | null
  /** Houve conquista, indicação ou informe importante nos últimos dias desta semana? */
  hadPriorityMessageThisWeek: boolean
  /** Para trial: não conflitar com welcome_d0/tour_d1/onboarding_d2 no mesmo dia. */
  hadOnboardingToday?: boolean
  now?: Date
}

export interface NextFeatureSelection {
  eligible: boolean
  reason?: string
  featureKey?: FeatureDiscoveryKey
  subVariant?: 'invite_member' | 'pdf_import'
}

const DAY_MS = 86_400_000

/**
 * Escolhe o próximo recurso não usado para a pessoa, respeitando cadência,
 * teto vitalício, dias úteis e prioridade de mensagens de relacionamento.
 */
export function selectNextFeatureTip(input: SelectNextFeatureInput): NextFeatureSelection {
  const now = input.now ?? new Date()

  if (input.sentFeatureKeys.length >= FEATURE_DISCOVERY_MAX_LIFETIME) {
    return { eligible: false, reason: 'max_lifetime_reached' }
  }

  if (input.audience === 'paid') {
    if (!isBusinessDayBRT(now)) {
      return { eligible: false, reason: 'weekend' }
    }
    if (input.hadPriorityMessageThisWeek) {
      return { eligible: false, reason: 'priority_message_this_week' }
    }
  } else if (input.hadOnboardingToday) {
    return { eligible: false, reason: 'onboarding_today' }
  }

  const minGapDays = input.audience === 'trial'
    ? FEATURE_DISCOVERY_TRIAL_GAP_DAYS
    : FEATURE_DISCOVERY_PAID_GAP_DAYS

  if (input.lastFeatureTipAt) {
    const lastMs = new Date(input.lastFeatureTipAt).getTime()
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < minGapDays * DAY_MS) {
      return { eligible: false, reason: 'cooldown_active' }
    }
  }

  const alreadySent = new Set(input.sentFeatureKeys)
  const order = input.audience === 'trial' ? FEATURE_DISCOVERY_TRIAL_ORDER : FEATURE_DISCOVERY_ORDER

  for (const key of order) {
    if (alreadySent.has(key)) continue
    if (isFeatureAlreadyUsed(key, input.facts)) continue
    const subVariant = key === 'pdf_or_invite'
      ? (input.facts.isCoupleOrCompany && input.facts.freeSeats > 0 ? 'invite_member' : 'pdf_import')
      : undefined
    return { eligible: true, featureKey: key, subVariant }
  }

  return { eligible: false, reason: 'all_features_covered' }
}