/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
  EmailText,
  firstNameOf,
  formatInt,
} from '../email-brand/index.ts'

interface FarewellImmediateProps {
  firstName?: string
  monthsTotal?: number
  dreamsCount?: number
  entriesCount?: number
  topCategory?: string
  giftLink?: string
}

const monthsLabel = (n: number) => (n === 1 ? '1 mês' : `${n} meses`)

const FarewellImmediateEmail = ({
  firstName,
  monthsTotal = 0,
  dreamsCount = 0,
  entriesCount = 0,
  topCategory = '',
  giftLink,
}: FarewellImmediateProps) => {
  const name = firstNameOf(firstName)
  const rows = [
    ...(monthsTotal > 0 ? [{ label: 'Tempo na Axia', value: monthsLabel(monthsTotal) }] : []),
    ...(entriesCount > 0 ? [{ label: 'Lançamentos registrados', value: formatInt(entriesCount) }] : []),
    ...(dreamsCount > 0 ? [{ label: 'Sonhos realizados', value: formatInt(dreamsCount) }] : []),
    ...(topCategory ? [{ label: 'Categoria mais presente', value: topCategory }] : []),
  ]

  return (
    <EmailLayout
      preview={`${name ? `${name}, obrigado pela jornada.` : 'Obrigado pela jornada.'} Seus lançamentos seguem guardados no plano Gratuito.`}
      eyebrow="ATÉ BREVE"
      title={name ? `${name}, obrigado pelo caminho juntos 🧡` : 'Obrigado pelo caminho juntos 🧡'}
      subtitle="Seu espaço segue no plano Gratuito. Obrigada pelo tempo com a Axia; você pode retomar quando quiser."
      cta={
        giftLink
          ? { label: 'Ver minha retrospectiva final', href: giftLink }
          : undefined
      }
      footerNote="Desejamos que o seu próximo ciclo financeiro seja cada vez mais leve. 🧡"
    >
      {rows.length > 0 ? <EmailMetricTable rows={rows} /> : null}

      <EmailCallout tone="neutral" title="✅ Seu histórico não é apagado">
        Seus lançamentos continuam guardados no app e seu espaço segue no plano Gratuito para consulta ou exportação. Exclusão de dados acontece somente se você solicitar.
      </EmailCallout>

      <EmailText>
        Se quiser voltar em algum momento, tudo continua no lugar esperando por você.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: FarewellImmediateEmail,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, obrigado pelo tempo na Axia 🧡`
      : 'Obrigado pelo tempo na Axia 🧡',
  displayName: 'Despedida imediata (cancelamento)',
  previewData: {
    firstName: 'Mariana',
    monthsTotal: 8,
    dreamsCount: 2,
    entriesCount: 214,
    topCategory: 'Alimentação',
    giftLink: 'https://app-axia.com.br/wrapped?t=abc',
  },
} satisfies TemplateEntry
