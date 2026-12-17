/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailLayout,
  EmailText,
  firstNameOf,
  formatInt,
} from '../email-brand/index.ts'

interface ReunionProps {
  firstName?: string
  activeDream?: string
  giftLink?: string
  entriesCount?: number
  topCategory?: string
}

const ReunionEmail = ({
  firstName,
  activeDream,
  giftLink,
  entriesCount,
  topCategory,
}: ReunionProps) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview={`${name ? `Oi, ${name}.` : 'Oi.'} Um convite para retomar do seu jeito na Axia.`}
      eyebrow="UM OI DA AXIA"
      title={name ? `Oi, ${name}! Passando por aqui 🧡` : 'Passando por aqui 🧡'}
      subtitle="Seu espaço continua disponível. Quando quiser, você pode abrir o painel e consultar seus registros."
      cta={{
        label: 'Abrir meu painel',
        href: giftLink || EMAIL_URLS.dashboard,
      }}
      footerNote="Que bom poder continuar esse caminho com você, quando fizer sentido. 🧡"
    >
      {entriesCount && entriesCount > 0 ? <EmailCallout tone="neutral" title="Seus registros neste espaço">
        Você tem <strong>{formatInt(entriesCount)} {entriesCount === 1 ? 'lançamento' : 'lançamentos'}</strong> para consultar no app
        {topCategory ? <>; <strong>{topCategory}</strong> aparece entre seus registros</> : null}.
      </EmailCallout> : null}
      <EmailText>
        Para retomar, abra o painel. Os registros continuam disponíveis no app; com um plano ativo, você também pode anotar pelo WhatsApp.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: ReunionEmail,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `Oi ${firstNameOf(data.firstName)}, um convite para retomar na Axia 🧡`
      : 'Um convite para retomar na Axia 🧡',
  displayName: 'Reencontro 30 dias',
  previewData: { firstName: 'Mariana', activeDream: 'Mochilão Chile', giftLink: 'https://app-axia.com.br/voltar?t=abc' },
} satisfies TemplateEntry
