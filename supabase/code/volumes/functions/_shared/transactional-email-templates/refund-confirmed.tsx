/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailHeroStat,
  EmailLayout,
  EmailMetricTable,
  EmailText,
  formatBRL,
} from '../email-brand/index.ts'

interface RefundConfirmedProps {
  amount?: number
  refundId?: string
  isFullRefund?: boolean
  method?: 'stripe' | 'pix'
  last4?: string | null
  reason?: string
}

const RefundConfirmedEmail = ({
  amount,
  refundId,
  isFullRefund,
  method,
  last4,
  reason,
}: RefundConfirmedProps) => {
  const isStripe = method !== 'pix'
  const amountText = formatBRL(amount ?? 0)
  const channelLabel = isStripe
    ? `Cartão${last4 ? ` final •••• ${last4}` : ''}`
    : 'chave PIX usada na cobrança'
  const eta = isStripe
    ? 'O estorno costuma aparecer na próxima fatura do cartão em 5 a 10 dias úteis, conforme o banco emissor.'
    : 'O crédito costuma cair na sua conta em poucos minutos, podendo levar até 1 dia útil.'

  const rows = [
    { label: 'Tipo', value: isFullRefund ? 'Estorno integral' : 'Estorno parcial' },
    { label: 'Destino', value: channelLabel },
    ...(refundId ? [{ label: 'Código do estorno', value: refundId, mono: true }] : []),
    ...(reason ? [{ label: 'Motivo', value: reason }] : []),
    { label: 'Valor devolvido', value: amountText, bold: true, dividerTop: true },
  ]

  return (
    <EmailLayout
      preview={`Estorno ${isFullRefund ? 'integral' : 'parcial'} de ${amountText} processado na Axia.`}
      eyebrow="COMPROVANTE DE ESTORNO"
      title="Seu estorno foi processado ✅"
      subtitle={`Devolvemos ${amountText} para o meio de pagamento original da sua assinatura.`}
      footerNote="Qualquer dúvida sobre o estorno, responda este e-mail com o código acima que verificamos para você. 🧡"
    >
      <EmailHeroStat
        label="Valor estornado"
        value={amountText}
        caption={eta}
        tone="positive"
      />

      <EmailMetricTable rows={rows} />

      {isStripe && refundId ? (
        <EmailCallout tone="neutral" title="📌 Guarde o código do estorno">
          Se o crédito não aparecer na fatura em até 10 dias úteis, apresente o código acima ao atendimento do seu banco como referência oficial da operação.
        </EmailCallout>
      ) : null}

      {isFullRefund ? (
        <EmailText>
          Como o estorno foi integral, a assinatura paga foi encerrada. Seus lançamentos continuam guardados no app e você segue no plano Gratuito caso queira voltar no futuro.
        </EmailText>
      ) : null}
    </EmailLayout>
  )
}

export const template = {
  component: RefundConfirmedEmail,
  subject: (data: Record<string, any>) =>
    `Estorno de ${formatBRL(data.amount ?? 0)} processado ✅`,
  displayName: 'Confirmação de estorno',
  previewData: {
    amount: 29.9,
    refundId: 're_3Til4DGkDXg4XliQ1za1speu',
    isFullRefund: true,
    method: 'stripe',
    last4: '1697',
    reason: 'Solicitação do cliente',
  },
} satisfies TemplateEntry
