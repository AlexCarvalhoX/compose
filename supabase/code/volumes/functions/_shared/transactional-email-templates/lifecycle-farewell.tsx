/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
} from '../email-brand/index.ts'

interface FarewellProps {
  firstName?: string
  giftConfirmed?: boolean
  giftDays?: number
  giftLink?: string
  expiresOn?: string
}

const FarewellEmail = ({
  firstName,
  giftDays = 30,
  giftConfirmed = false,
  giftLink,
  expiresOn,
}: FarewellProps) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview="Um convite para retomar do seu jeito, quando fizer sentido."
      eyebrow="UM CONVITE DE RETORNO"
      title={name ? `${name}, um convite de retorno 🧡` : 'Um convite de retorno 🧡'}
      subtitle="Quando fizer sentido, você pode abrir a Axia e retomar do seu jeito."
      cta={{
        label: giftConfirmed ? 'Ver meu presente' : 'Abrir a Axia',
        href: giftConfirmed && giftLink ? giftLink : EMAIL_URLS.dashboard,
      }}
      footerNote="Tudo bem se a resposta for não. Este é o convite de retorno deste ciclo. 🧡"
    >
      {giftConfirmed ? <EmailHeroStat
        label="Presente confirmado"
        value={`${giftDays} dias grátis`}
        caption={
          expiresOn
            ? `Confira no painel as condições e a validade informada: ${expiresOn}.`
            : 'Crédito confirmado. Confira os detalhes no painel.'
        }
        tone="brand"
      /> : null}

      <EmailText>
        Um passo do seu jeito, no seu tempo. No app, você pode consultar seus registros e anotar um gasto quando quiser.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: FarewellEmail,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, um convite para retomar 🧡`
      : 'Um convite para retomar na Axia 🧡',
  displayName: 'Despedida 30 dias',
  previewData: { firstName: 'Mariana', giftConfirmed: true, giftDays: 30, giftLink: 'https://app-axia.com.br/despedida?t=abc', expiresOn: '15/06/2026' },
} satisfies TemplateEntry
