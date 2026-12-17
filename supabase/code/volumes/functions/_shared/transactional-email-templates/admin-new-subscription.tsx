/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailLayout,
  EmailMetricTable,
  formatBRL,
} from '../email-brand/index.ts'

interface Props {
  planName?: string
  paymentMethod?: string
  amount?: number | string
  subscriberEmail?: string
  subscriberName?: string
  organizationId?: string
  occurredAt?: string
  billingPeriod?: string
}

const AdminNewSubscriptionEmail = ({
  planName,
  paymentMethod,
  amount,
  subscriberEmail,
  subscriberName,
  organizationId,
  occurredAt,
  billingPeriod,
}: Props) => {
  const rows = [
    { label: 'Plano', value: planName || '—', bold: true },
    { label: 'Método', value: (paymentMethod || '—').toUpperCase() },
    { label: 'Valor', value: formatBRL(amount), bold: true },
    ...(billingPeriod ? [{ label: 'Período', value: billingPeriod === 'annual' ? 'Anual' : 'Mensal' }] : []),
    { label: 'Assinante', value: subscriberName || subscriberEmail || '—', dividerTop: true },
    ...(subscriberEmail && subscriberName ? [{ label: 'E-mail', value: subscriberEmail }] : []),
    { label: 'Organização', value: organizationId || '—', mono: true },
    { label: 'Quando', value: occurredAt || new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) },
  ]

  return (
    <EmailLayout
      variant="internal"
      preview={`Nova assinatura na Axia: ${planName || 'plano'} (${(paymentMethod || '—').toUpperCase()})`}
      eyebrow="NOTIFICAÇÃO INTERNA · ASSINATURAS"
      title="💸 Nova assinatura na Axia"
      subtitle="Acabou de entrar uma assinatura nova."
    >
      <EmailMetricTable rows={rows} tone="warm" />
    </EmailLayout>
  )
}

export const template = {
  component: AdminNewSubscriptionEmail,
  subject: (data: Record<string, any>) =>
    `[Axia] Nova assinatura: ${data.planName || 'plano'} via ${(data.paymentMethod || '—').toUpperCase()}`,
  displayName: 'Admin — Nova assinatura',
  previewData: {
    planName: 'Pessoal',
    paymentMethod: 'pix',
    amount: 29.9,
    subscriberEmail: 'cliente@exemplo.com',
    subscriberName: 'Cliente Exemplo',
    organizationId: '00000000-0000-0000-0000-000000000000',
    billingPeriod: 'monthly',
  },
} satisfies TemplateEntry
