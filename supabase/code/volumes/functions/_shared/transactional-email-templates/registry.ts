/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

export interface TemplateEntry {
  component: React.ComponentType<any>
  subject: string | ((data: Record<string, any>) => string)
  to?: string
  displayName?: string
  previewData?: Record<string, any>
}

import { template as welcome } from './welcome.tsx'
import { template as planConfirmed } from './plan-confirmed.tsx'
import { template as planChanged } from './plan-changed.tsx'
import { template as paymentFailed } from './payment-failed.tsx'
import { template as subscriptionCancelled } from './subscription-cancelled.tsx'
import { template as trialExpiring } from './trial-expiring.tsx'
import { template as trialExpired } from './trial-expired.tsx'
import { template as freeTierMonthly } from './free-tier-monthly.tsx'
import { template as monthlyReportReady } from './monthly-report-ready.tsx'
import { template as goalAchieved } from './goal-achieved.tsx'
import { template as usageLimitReached } from './usage-limit-reached.tsx'
import { template as usageWarning } from './usage-warning.tsx'
import { template as lifecycleWrappedAnniversary } from './lifecycle-wrapped-anniversary.tsx'
import { template as lifecycleDreamRealized } from './lifecycle-dream-realized.tsx'
import { template as lifecycleDebtCleared } from './lifecycle-debt-cleared.tsx'
import { template as lifecycleReunion } from './lifecycle-reunion.tsx'
import { template as lifecycleSignupNoOrg } from './lifecycle-signup-no-org.tsx'
import { template as lifecycleInactivityD14 } from './lifecycle-inactivity-d14.tsx'
import { template as lifecycleFarewell } from './lifecycle-farewell.tsx'
import { template as lifecycleFarewellImmediate } from './lifecycle-farewell-immediate.tsx'
import { template as lifecycleStreak90d } from './lifecycle-streak-90d.tsx'
import { template as stripeReconcileAlert } from './stripe-reconcile-alert.tsx'
import { template as refundConfirmed } from './refund-confirmed.tsx'
import { template as feedbackResolved } from './feedback-resolved.tsx'
import { template as lifecycleCheckoutAbandonedReminder } from './lifecycle-checkout-abandoned-reminder.tsx'
import { template as lifecycleCheckoutAbandonedFinal } from './lifecycle-checkout-abandoned-final.tsx'
import { template as lifecycleTrialExpiredReminder } from './lifecycle-trial-expired-reminder.tsx'
import { template as lifecycleTrialExpiredFinal } from './lifecycle-trial-expired-final.tsx'
import { template as adminNewSubscription } from './admin-new-subscription.tsx'
import { template as adminSubscriptionEvent } from './admin-subscription-event.tsx'
import { template as subscriptionRenewed } from './subscription-renewed.tsx'
import { template as dbHealthAlert } from './db-health-alert.tsx'
import { template as emailVerifyCode } from './email-verify-code.tsx'
import { template as whatsappInstanceAlert } from './wa-instance-alert.tsx'
import { template as aiGatewayAlert } from './ai-gateway-alert.tsx'
import { template as accountDeleteAlert } from './account-delete-alert.tsx'
import { template as credentialExpiryAlert } from './credential-expiry-alert.tsx'

export const TEMPLATES: Record<string, TemplateEntry> = {
  'welcome': welcome,
  'plan-confirmed': planConfirmed,
  'plan-changed': planChanged,
  'payment-failed': paymentFailed,
  'subscription-cancelled': subscriptionCancelled,
  'trial-expiring': trialExpiring,
  'trial-expired': trialExpired,
  'free-tier-monthly': freeTierMonthly,
  'monthly-report-ready': monthlyReportReady,
  'goal-achieved': goalAchieved,
  'usage-limit-reached': usageLimitReached,
  'usage-warning': usageWarning,
  'lifecycle-wrapped-anniversary': lifecycleWrappedAnniversary,
  'lifecycle-dream-realized': lifecycleDreamRealized,
  'lifecycle-debt-cleared': lifecycleDebtCleared,
  'lifecycle-reunion': lifecycleReunion,
  'lifecycle-signup-no-org': lifecycleSignupNoOrg,
  'lifecycle-inactivity-d14': lifecycleInactivityD14,
  'lifecycle-farewell': lifecycleFarewell,
  'lifecycle-farewell-immediate': lifecycleFarewellImmediate,
  'lifecycle-streak-90d': lifecycleStreak90d,
  'stripe-reconcile-alert': stripeReconcileAlert,
  'refund-confirmed': refundConfirmed,
  'feedback-resolved': feedbackResolved,
  'lifecycle-checkout-abandoned-reminder': lifecycleCheckoutAbandonedReminder,
  'lifecycle-checkout-abandoned-final': lifecycleCheckoutAbandonedFinal,
  'lifecycle-trial-expired-reminder': lifecycleTrialExpiredReminder,
  'lifecycle-trial-expired-final': lifecycleTrialExpiredFinal,
  'admin-new-subscription': adminNewSubscription,
  'admin-subscription-event': adminSubscriptionEvent,
  'subscription-renewed': subscriptionRenewed,
  'db-health-alert': dbHealthAlert,
  'email-verify-code': emailVerifyCode,
  'whatsapp-instance-alert': whatsappInstanceAlert,
  'ai-gateway-alert': aiGatewayAlert,
  'account-delete-alert': accountDeleteAlert,
  'credential-expiry-alert': credentialExpiryAlert,
}

/**
 * Nível de cada modelo.
 *
 * 'essential' — comunicação contratual/transacional que o usuário NÃO pode
 *   desligar (cobrança, pagamento recusado, fim de trial, reembolso, exclusão
 *   de dados, alertas internos). Só é bloqueada quando o endereço está morto
 *   (devolução permanente) — e nesse caso cai no fallback multicanal.
 * 'optional' — engajamento/relacionamento. Um descadastro bloqueia só isso.
 */
export type TemplateTier = 'essential' | 'optional'

export const TEMPLATE_TIERS: Record<string, TemplateTier> = {
  // ——— Essenciais (conta, cobrança, dados) ———
  'welcome': 'essential',
  'plan-confirmed': 'essential',
  'plan-changed': 'essential',
  'payment-failed': 'essential',
  'subscription-cancelled': 'essential',
  'subscription-renewed': 'essential',
  'refund-confirmed': 'essential',
  'feedback-resolved': 'essential',
  'trial-expiring': 'essential',
  'trial-expired': 'essential',
  'usage-limit-reached': 'essential',
  // Confirmação de e-mail: prova de identidade da conta, nunca engajamento.
  'email-verify-code': 'essential',
  // ——— Internos (destinatário fixo da equipe) ———
  'stripe-reconcile-alert': 'essential',
  'db-health-alert': 'essential',
  'whatsapp-instance-alert': 'essential',
  'ai-gateway-alert': 'essential',
  'account-delete-alert': 'essential',
  'credential-expiry-alert': 'essential',
  'admin-new-subscription': 'essential',
  'admin-subscription-event': 'essential',
  // ——— Opcionais (engajamento) ———
  'monthly-report-ready': 'optional',
  'free-tier-monthly': 'optional',
  'goal-achieved': 'optional',
  'usage-warning': 'optional',
  'lifecycle-wrapped-anniversary': 'optional',
  'lifecycle-dream-realized': 'optional',
  'lifecycle-debt-cleared': 'optional',
  'lifecycle-reunion': 'optional',
  'lifecycle-signup-no-org': 'optional',
  'lifecycle-inactivity-d14': 'optional',
  'lifecycle-farewell': 'optional',
  'lifecycle-farewell-immediate': 'optional',
  'lifecycle-streak-90d': 'optional',
  'lifecycle-checkout-abandoned-reminder': 'optional',
  'lifecycle-checkout-abandoned-final': 'optional',
  'lifecycle-trial-expired-reminder': 'optional',
  'lifecycle-trial-expired-final': 'optional',
}

/** Fail-safe: modelo não classificado é tratado como opcional (nunca força envio). */
export function templateTier(templateName: string): TemplateTier {
  return TEMPLATE_TIERS[templateName] ?? 'optional'
}
