/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_COLORS,
  EMAIL_URLS,
  EmailCallout,
  EmailHeroStat,
  EmailLayout,
  EmailMetricTable,
  EmailRatioBar,
  EmailText,
  firstNameOf,
  formatBRL,
  formatInt,
} from '../email-brand/index.ts'

interface MonthlyReportProps {
  firstName?: string
  monthLabel?: string
  totalReceitas?: number
  totalDespesas?: number
  saldo?: number
  spaceName?: string
  topCategory?: string
  topCategoryAmount?: number
  entriesCount?: number
  prevDespesas?: number
}

const MonthlyReportReadyEmail = ({
  firstName,
  monthLabel = 'Novembro/2026',
  totalReceitas = 0,
  totalDespesas = 0,
  saldo = 0,
  spaceName,
  topCategory,
  topCategoryAmount,
  entriesCount,
  prevDespesas,
}: MonthlyReportProps) => {
  const name = firstNameOf(firstName)
  const isPositive = saldo >= 0
  const absSaldo = Math.abs(saldo)
  const saldoCaption =
    saldo > 0
      ? `Sobraram ${formatBRL(absSaldo)} depois de pagar todas as despesas do mês.`
      : saldo < 0
        ? `Você gastou ${formatBRL(absSaldo)} a mais do que recebeu neste mês.`
        : 'Suas entradas e saídas fecharam exatamente empatadas neste mês.'

  const expenseDeltaPct =
    typeof prevDespesas === 'number' && prevDespesas > 0 && totalDespesas > 0
      ? Math.round(((totalDespesas - prevDespesas) / prevDespesas) * 100)
      : null

  const topCategoryPct =
    topCategory && typeof topCategoryAmount === 'number' && topCategoryAmount > 0 && totalDespesas > 0
      ? Math.round((topCategoryAmount / totalDespesas) * 100)
      : null

  const previewText = `${monthLabel} fechou com ${formatBRL(totalReceitas)} em receitas e ${formatBRL(totalDespesas)} em despesas.`

  const rows = [
    { label: 'Entradas (receitas)', value: formatBRL(totalReceitas), color: EMAIL_COLORS.positive },
    { label: 'Saídas (despesas)', value: formatBRL(totalDespesas), color: EMAIL_COLORS.negative },
    ...(topCategory && typeof topCategoryAmount === 'number' && topCategoryAmount > 0
      ? [
          {
            label: `Maior categoria (${topCategory})`,
            value: `${formatBRL(topCategoryAmount)}${topCategoryPct ? ` · ${topCategoryPct}%` : ''}`,
          },
        ]
      : []),
    ...(typeof entriesCount === 'number' && entriesCount > 0
      ? [{ label: 'Lançamentos fechados', value: formatInt(entriesCount) }]
      : []),
    {
      label: 'Saldo final',
      value: formatBRL(saldo),
      color: isPositive ? EMAIL_COLORS.positive : EMAIL_COLORS.negative,
      bold: true,
      dividerTop: true,
    },
  ]

  const tipTitle = isPositive ? '💡 Próximo passo inteligente' : '💡 Onde vale olhar primeiro'
  const tipBody = isPositive
    ? `Você fechou ${monthLabel} no azul. Que tal direcionar parte desses ${formatBRL(absSaldo)} para um dos seus sonhos ou reserva de emergência?`
    : topCategory
      ? `${topCategory} concentrou a maior fatia das suas saídas em ${monthLabel}. Abrir o detalhamento no painel mostra rápido onde dá para ganhar folga neste mês.`
      : `No painel você enxerga cada categoria de ${monthLabel} e encontra rápido onde ajustar para o próximo mês fechar com mais folga.`

  return (
    <EmailLayout
      preview={previewText}
      eyebrow={`RESUMO DE ${monthLabel.toUpperCase()}${spaceName ? ` · ${spaceName.toUpperCase()}` : ''}`}
      title={name ? `${name}, fechamos ${monthLabel} 📊` : `Fechamos ${monthLabel} 📊`}
      subtitle={
        <>
          Fechei os números reais de <strong>{monthLabel}</strong>
          {spaceName ? <> no espaço <strong>{spaceName}</strong></> : null} para você enxergar o mês inteiro em poucos segundos.
        </>
      }
      cta={{
        label: 'Ver análise completa no painel',
        href: EMAIL_URLS.dashboard,
      }}
      footerNote="Resumo gerado automaticamente com base nos lançamentos pagos e recebidos do período. Para anotar novos gastos no dia a dia, é só mandar mensagem, áudio ou foto no WhatsApp. 🧡"
    >
      <EmailHeroStat
        label={`Saldo de ${monthLabel}`}
        value={formatBRL(saldo)}
        caption={saldoCaption}
        tone={isPositive ? 'positive' : 'negative'}
      />

      <EmailRatioBar
        leftLabel="Receitas"
        rightLabel="Despesas"
        leftValue={totalReceitas}
        rightValue={totalDespesas}
      />

      <EmailMetricTable rows={rows} />

      {expenseDeltaPct !== null && expenseDeltaPct !== 0 ? (
        <EmailText>
          Em relação ao mês anterior, suas despesas {expenseDeltaPct > 0 ? 'subiram' : 'caíram'}{' '}
          <strong>{Math.abs(expenseDeltaPct)}%</strong> ({formatBRL(prevDespesas)} no mês passado).
        </EmailText>
      ) : null}

      <EmailCallout tone={isPositive ? 'success' : 'warm'} title={tipTitle}>
        {tipBody}
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: MonthlyReportReadyEmail,
  subject: (data: Record<string, any>) => {
    const month = data.monthLabel || 'Seu mês'
    const space = data.spaceName ? ` (${data.spaceName})` : ''
    if (typeof data.totalReceitas === 'number' && data.totalReceitas > 0) {
      return `${month} fechou: ${formatBRL(data.totalReceitas)} entraram${space} 📊`
    }
    return `Seu resumo de ${month}${space} está pronto 📊`
  },
  displayName: 'Relatório mensal pronto',
  previewData: {
    firstName: 'Alex',
    monthLabel: 'Novembro/2026',
    totalReceitas: 15969.69,
    totalDespesas: 21706.65,
    saldo: -5736.96,
    spaceName: 'Alex Carvalho',
    topCategory: 'Moradia',
    topCategoryAmount: 6840.0,
    entriesCount: 74,
    prevDespesas: 19450.0,
  },
} satisfies TemplateEntry
