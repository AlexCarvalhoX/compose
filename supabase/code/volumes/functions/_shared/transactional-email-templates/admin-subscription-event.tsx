/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailLayout,
  EmailMetricTable,
  formatBRL,
} from '../email-brand/index.ts'
import type { MetricRowItem } from '../email-brand/index.ts'

type EventType =
  | 'new_subscription'
  | 'payment_failed'
  | 'cancelled'
  | 'refunded'
  | 'downgrade'
  | 'upgrade'
  | 'plan_change'
  | 'dispute_opened'
  | 'dispute_lost'
  | 'renewed'

interface Props {
  eventType?: EventType | string
  planName?: string
  previousPlan?: string
  paymentMethod?: string
  amount?: number | string
  subscriberEmail?: string
  subscriberName?: string
  organizationId?: string
  occurredAt?: string
  billingPeriod?: string
  reason?: string
  planKeyRaw?: string
  contextLine?: string
  accessState?: string
  extra?: Record<string, string | number | undefined>
}

const EVENT_LABELS: Record<string, { title: string; emoji: string; tone: string }> = {
  new_subscription: { title: 'Nova assinatura', emoji: '💸', tone: 'positivo' },
  renewed:          { title: 'Renovação confirmada', emoji: '🔁', tone: 'positivo' },
  payment_failed:   { title: 'Cobrança recusada', emoji: '⚠️', tone: 'atenção' },
  cancelled:        { title: 'Assinatura cancelada', emoji: '🚪', tone: 'atenção' },
  refunded:         { title: 'Reembolso emitido', emoji: '↩️', tone: 'atenção' },
  downgrade:        { title: 'Downgrade de plano', emoji: '⬇️', tone: 'neutro' },
  upgrade:          { title: 'Upgrade de plano', emoji: '⬆️', tone: 'positivo' },
  plan_change:      { title: 'Mudança de plano', emoji: '🔀', tone: 'neutro' },
  dispute_opened:   { title: 'Chargeback aberto', emoji: '🚨', tone: 'crítico' },
  dispute_lost:     { title: 'Chargeback perdido', emoji: '🚨', tone: 'crítico' },
}

const AdminSubscriptionEventEmail = ({
  eventType = 'new_subscription',
  planName,
  previousPlan,
  paymentMethod,
  amount,
  subscriberEmail,
  subscriberName,
  organizationId,
  occurredAt,
  billingPeriod,
  reason,
  planKeyRaw,
  contextLine,
  accessState,
  extra,
}: Props) => {
  const meta = EVENT_LABELS[String(eventType)] || EVENT_LABELS.new_subscription
  const rows: MetricRowItem[] = [
    { label: 'Evento', value: String(eventType) },
    { label: 'Plano', value: planName || '—', bold: true },
    ...(accessState ? [{ label: 'Acesso', value: accessState }] : []),
    ...(previousPlan ? [{ label: 'Plano anterior', value: previousPlan }] : []),
    { label: 'Método', value: (paymentMethod || '—').toUpperCase() },
    { label: 'Valor', value: formatBRL(amount), bold: true },
    ...(billingPeriod ? [{ label: 'Período', value: billingPeriod === 'annual' ? 'Anual' : 'Mensal' }] : []),
    ...(reason ? [{ label: 'Motivo', value: reason }] : []),
    { label: 'Assinante', value: subscriberName || subscriberEmail || '—', dividerTop: true },
    ...(subscriberEmail && subscriberName ? [{ label: 'E-mail', value: subscriberEmail }] : []),
    ...(planKeyRaw ? [{ label: 'Chave do plano', value: planKeyRaw, mono: true }] : []),
    { label: 'Organização', value: organizationId || '—', mono: true },
    { label: 'Quando', value: occurredAt || new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) },
  ]
  if (extra && Object.keys(extra).length > 0) {
    Object.entries(extra).forEach(([k, v], idx) => {
      rows.push({ label: k, value: String(v ?? '—'), dividerTop: idx === 0 })
    })
  }

  return (
    <EmailLayout
      variant="internal"
      preview={`${meta.emoji} ${meta.title}: ${planName || 'plano'} (${(paymentMethod || '—').toUpperCase()})`}
      eyebrow={`EVENTO DE ASSINATURA · ${meta.tone.toUpperCase()}`}
      title={`${meta.emoji} ${meta.title}`}
      subtitle={contextLine || `Notificação interna automática (${meta.tone}).`}
    >
      <EmailMetricTable
        rows={rows}
        tone={meta.tone === 'crítico' ? 'danger' : meta.tone === 'positivo' ? 'success' : 'warm'}
      />
    </EmailLayout>
  )
}

export const template = {
  component: AdminSubscriptionEventEmail,
  subject: (data: Record<string, any>) => {
    const meta = EVENT_LABELS[String(data.eventType || 'new_subscription')] || EVENT_LABELS.new_subscription
    const parts = [data.planName || 'plano']
    if (data.amount !== undefined && data.amount !== null && data.amount !== '') {
      parts.push(formatBRL(data.amount))
    }
    parts.push((data.paymentMethod || '—').toString().toUpperCase())
    return `[Axia] ${meta.emoji} ${meta.title} — ${parts.join(' · ')}`
  },
  displayName: 'Admin — Evento de assinatura',
  previewData: {
    eventType: 'payment_failed',
    planName: 'Casal',
    planKeyRaw: 'casal',
    paymentMethod: 'stripe',
    amount: 49.9,
    accessState: 'pausado',
    contextLine: 'Cliente desde 24/07/2026, último pagamento R$ 49,90 em 24/07/2026.',
    subscriberEmail: 'cliente@exemplo.com',
    organizationId: '00000000-0000-0000-0000-000000000000',
    reason: 'Renovação recusada — assinatura em atraso (subscription_past_due)',
  },
} satisfies TemplateEntry
