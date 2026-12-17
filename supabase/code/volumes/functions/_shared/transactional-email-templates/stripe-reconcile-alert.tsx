/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
  EmailText,
} from '../email-brand/index.ts'

type Reason = 'error' | 'checkout_abandoned' | 'limbo' // 'limbo' kept for backward compat

interface Props {
  orgId?: string
  orgName?: string
  ownerName?: string
  ownerEmail?: string
  isInternal?: boolean
  stripeCustomerId?: string
  reason?: Reason
  errorMessage?: string
  adminUrl?: string
  trailSummary?: string | null
  trailVerdict?: string | null
}


const isCheckoutAbandoned = (r?: string) => r === 'checkout_abandoned' || r === 'limbo'

const titleFor = (r?: string) =>
  isCheckoutAbandoned(r) ? 'Checkout Stripe não concluído' : 'Reconciliação Stripe falhou'

const previewFor = (r?: string) =>
  isCheckoutAbandoned(r)
    ? 'Pagamento não concluído: veja o que o Stripe registrou.'
    : 'Reconciliação Stripe precisa de atenção manual.'

const introFor = (r?: string) =>
  isCheckoutAbandoned(r)
    ? 'Esta organização criou um cliente no Stripe, mas nunca finalizou o pagamento. Não há assinatura ativa nem cobrança pendente.'
    : 'A reconciliação automática com o Stripe não foi concluída por um erro técnico.'

const reasonLabel = (r?: string) =>
  isCheckoutAbandoned(r)
    ? 'Cliente Stripe sem assinatura há mais de 24 horas'
    : 'Erro técnico durante a reconciliação automática'

const StripeReconcileAlertEmail = ({
  orgId,
  orgName,
  ownerName,
  ownerEmail,
  isInternal,
  stripeCustomerId,
  reason,
  errorMessage,
  adminUrl,
  trailSummary,
  trailVerdict,
}: Props) => {
  const abandoned = isCheckoutAbandoned(reason)
  const rows = [
    { label: 'Cliente', value: ownerName || '(sem nome)' },
    { label: 'E-mail', value: ownerEmail || '—' },
    { label: 'Organização', value: orgName || '(sem nome)' },
    { label: 'ID da organização', value: orgId || '—', mono: true },
    { label: 'Cliente Stripe', value: stripeCustomerId || '—', mono: true },
    { label: 'Motivo', value: reasonLabel(reason) },
    ...(errorMessage ? [{ label: 'Detalhe técnico', value: errorMessage, mono: true }] : []),
  ]

  return (
    <EmailLayout
      variant="internal"
      preview={previewFor(reason)}
      eyebrow="ALERTA INTERNO · STRIPE"
      title={titleFor(reason)}
      subtitle={introFor(reason)}
      cta={adminUrl ? { label: 'Abrir no admin', href: adminUrl } : undefined}
      footerNote="Enviado no máximo uma vez a cada 6 horas por organização até a situação ser resolvida."
    >
      {isInternal ? (
        <EmailCallout tone="warning" title="Conta interna">
          Acesso concedido pelo admin (sem checkout). Pode ignorar este alerta.
        </EmailCallout>
      ) : null}

      {trailSummary ? (
        <EmailText>
          <strong>O que o Stripe registrou:</strong> {trailSummary}
        </EmailText>
      ) : null}

      <EmailMetricTable rows={rows} tone={abandoned ? 'warm' : 'danger'} />

      {abandoned && trailVerdict !== 'card_declined' ? (
        <EmailCallout tone="success" title="Nenhuma cobrança realizada">
          Não há valor a estornar nem pagamento perdido: apenas um cliente Stripe sem assinatura associada.
        </EmailCallout>
      ) : null}
    </EmailLayout>
  )
}

export const template = {
  component: StripeReconcileAlertEmail,
  subject: (data: Record<string, any>) => {
    const r = data?.reason
    const who = data?.ownerName || data?.orgName || data?.orgId || 'organização'
    return isCheckoutAbandoned(r)
      ? `[Axia] Checkout Stripe não concluído — ${who}`
      : `[Axia] Reconciliação Stripe falhou — ${who}`
  },
  displayName: 'Alerta: Stripe (reconciliação / checkout)',
  previewData: {
    orgId: '30ab1dce-08a6-4b8e-aed8-900b018d6871',
    orgName: 'Axia Usuario',
    ownerName: 'Maria Silva',
    ownerEmail: 'axiausuario@gmail.com',
    stripeCustomerId: 'cus_xxx',
    reason: 'checkout_abandoned',
    adminUrl: 'https://app-axia.com.br/admin/organizacoes',
  },
} satisfies TemplateEntry
