/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailHeroStat,
  EmailLayout,
  EmailMetricTable,
  EmailText,
  formatBRL,
} from '../email-brand/index.ts'

interface Props {
  planName?: string
  amount?: number
  paymentMethod?: 'stripe' | 'pix' | string
  billingPeriod?: 'monthly' | 'annual' | string
}

const RenewedEmail = ({ planName, amount, paymentMethod, billingPeriod }: Props) => {
  const methodLabel = paymentMethod === 'pix' ? 'PIX' : 'Cartão'
  const periodLabel = billingPeriod === 'annual' ? 'anual' : 'mensal'
  const label = planName || 'Axia'
  const amountText = formatBRL(amount)

  return (
    <EmailLayout
      preview={`Renovação ${periodLabel} do plano ${label} confirmada (${amountText}). Tudo segue ativo.`}
      eyebrow="COMPROVANTE DE RENOVAÇÃO"
      title="Renovação confirmada ✅"
      subtitle={`Mais um ciclo ${periodLabel} do plano ${label} garantido sem sobressaltos.`}
      cta={{
        label: 'Gerenciar assinatura',
        href: EMAIL_URLS.settings,
      }}
      footerNote="Você não precisa fazer nada agora. Caso queira ajustar o plano ou o cartão, é só acessar Configurações. 🧡"
    >
      <EmailHeroStat
        label={`Cobrança ${periodLabel}`}
        value={amountText}
        caption={`Pago via ${methodLabel}. Seu acesso segue 100% ativo.`}
        tone="positive"
      />

      <EmailMetricTable
        rows={[
          { label: 'Plano', value: label },
          { label: 'Ciclo', value: billingPeriod === 'annual' ? 'Anual' : 'Mensal' },
          { label: 'Forma de pagamento', value: methodLabel },
          { label: 'Valor pago', value: amountText, bold: true, dividerTop: true },
        ]}
      />

      <EmailText muted>
        Obrigado por continuar cuidando das suas finanças com a Axia.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: RenewedEmail,
  subject: (data: Record<string, any>) => {
    const amountPart = typeof data.amount === 'number' ? ` (${formatBRL(data.amount)})` : ''
    return `Renovação confirmada: plano ${data.planName || 'Axia'}${amountPart} ✅`
  },
  displayName: 'Renovação de assinatura',
  previewData: { planName: 'Pessoal', amount: 29.9, paymentMethod: 'stripe', billingPeriod: 'monthly' },
} satisfies TemplateEntry
