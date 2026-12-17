/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_COLORS,
  EMAIL_URLS,
  EmailHeroStat,
  EmailLayout,
  EmailMetricTable,
  EmailText,
  formatBRL,
  formatInt,
} from '../email-brand/index.ts'

interface DebtClearedProps {
  seriesLabel?: string
  totalPaid?: number
  parcelasCount?: number
  monthsTaken?: number
  monthlyRelief?: number
}

const DebtClearedEmail = ({
  seriesLabel = 'sua série',
  totalPaid = 0,
  parcelasCount = 0,
  monthsTaken = 1,
  monthlyRelief = 0,
}: DebtClearedProps) => {
  const monthsLabel = monthsTaken === 1 ? '1 mês' : `${monthsTaken} meses`
  const rows = [
    { label: 'Parcelas concluídas', value: formatInt(parcelasCount) },
    { label: 'Tempo de pagamento', value: monthsLabel },
    ...(monthlyRelief > 0
      ? [{ label: 'Folga mensal liberada', value: `${formatBRL(monthlyRelief)}/mês`, color: EMAIL_COLORS.positive, bold: true }]
      : []),
    { label: 'Total pago', value: formatBRL(totalPaid), bold: true, dividerTop: true },
  ]

  return (
    <EmailLayout
      preview={`${seriesLabel} ficou quitada: ${formatBRL(totalPaid)} pagos em ${parcelasCount} parcelas.`}
      eyebrow="PARCELAMENTO CONCLUÍDO"
      title={`${seriesLabel} quitada ✅`}
      subtitle="Última parcela paga. Um compromisso a menos no seu orçamento mensal."
      cta={{
        label: 'Planejar o destino dessa folga',
        href: EMAIL_URLS.dreams,
      }}
      footerNote="Um compromisso concluído. Que bom acompanhar esse momento com você. 🧡"
    >
      <EmailHeroStat
        label={monthlyRelief > 0 ? 'Folga mensal a partir de agora' : 'Total quitado'}
        value={monthlyRelief > 0 ? `${formatBRL(monthlyRelief)}/mês` : formatBRL(totalPaid)}
        caption={
          monthlyRelief > 0
            ? `${formatInt(parcelasCount)} parcelas concluídas ao longo de ${monthsLabel} (${formatBRL(totalPaid)} no total).`
            : `${formatInt(parcelasCount)} parcelas concluídas ao longo de ${monthsLabel}.`
        }
        tone="positive"
      />

      <EmailMetricTable rows={rows} />

      <EmailText>
        {monthlyRelief > 0
          ? `Esta série deixa de cobrar ${formatBRL(monthlyRelief)} por mês. Antes de escolher um próximo objetivo, confira os demais compromissos do seu espaço.`
          : 'Vale aproveitar o fechamento desse ciclo para olhar seus próximos objetivos no painel.'}
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: DebtClearedEmail,
  subject: (data: Record<string, any>) => `${data.seriesLabel || 'Sua série'} quitada ✅`,
  displayName: 'Dívida quitada',
  previewData: { seriesLabel: 'Cartão Nubank', totalPaid: 4200, parcelasCount: 12, monthsTaken: 12, monthlyRelief: 350 },
} satisfies TemplateEntry
