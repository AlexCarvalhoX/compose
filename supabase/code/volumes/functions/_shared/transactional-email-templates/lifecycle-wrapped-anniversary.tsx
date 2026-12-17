/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
} from '../email-brand/index.ts'

interface WrappedAnniversaryProps {
  firstName?: string
  years?: number
  giftConfirmed?: boolean
  giftDays?: number
  giftLink?: string
  activeDream?: string
}

const WrappedAnniversaryEmail = ({
  firstName,
  years = 1,
  giftDays = 30,
  giftConfirmed = false,
  giftLink,
  activeDream,
}: WrappedAnniversaryProps) => {
  const name = firstNameOf(firstName)
  const yearsLabel = years === 1 ? '1 ano' : `${years} anos`

  return (
    <EmailLayout
      preview={`${yearsLabel} de Axia: seus registros reunidos para olhar esse período com calma.`}
      eyebrow={`ANIVERSÁRIO DE ${yearsLabel.toUpperCase()}`}
      title={name ? `${name}, ${yearsLabel} juntos na Axia 🎉` : `${yearsLabel} juntos na Axia 🎉`}
      subtitle={giftConfirmed ? `Para celebrar este período, ${giftDays} dias grátis foram creditados na sua conta. Confira os detalhes no painel.` : "Que bom poder acompanhar esse caminho com você. Sua retrospectiva reúne seus registros para olhar esse período com calma."}
      cta={{
        label: 'Abrir minha retrospectiva',
        href: giftLink || EMAIL_URLS.wrapped,
      }}
      footerNote="Obrigado por confiar suas finanças à Axia nesse ciclo. Que venha um ano ainda melhor. 🧡"
    >
      {giftConfirmed ? <EmailHeroStat
        label="Presente de aniversário"
        value={`${giftDays} dias grátis`}
        caption="Crédito confirmado. Confira os detalhes no painel."
        tone="brand"
      /> : null}

      {activeDream ? (
        <EmailCallout tone="warm" title={`🎯 Seu próximo horizonte: ${activeDream}`}>
          Você pode continuar acompanhando esse objetivo no painel, no seu ritmo.
        </EmailCallout>
      ) : null}

      <EmailText>
        Sua retrospectiva reúne em um só lugar tudo o que você organizou e construiu ao longo desse período.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: WrappedAnniversaryEmail,
  subject: (data: Record<string, any>) => {
    const y = Number(data.years ?? 1)
    const label = y === 1 ? '1 ano' : `${y} anos`
    return `${label} com a Axia: sua retrospectiva 🧡`
  },
  displayName: 'Wrapped — aniversário Axia',
  previewData: { firstName: 'Mariana', years: 1, giftConfirmed: true, giftDays: 30, giftLink: 'https://app-axia.com.br/wrapped/2026?t=abc', activeDream: 'Mochilão Chile' },
} satisfies TemplateEntry
