/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
  formatInt,
} from '../email-brand/index.ts'

interface StreakProps {
  firstName?: string
  streakDays?: number
}

const Streak90dEmail = ({ firstName, streakDays = 90 }: StreakProps) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview={`${formatInt(streakDays)} dias de constância cuidando das suas finanças na Axia.`}
      eyebrow="MARCO DE CONSTÂNCIA"
      title={name ? `${name}, ${formatInt(streakDays)} dias de constância 🔥` : `${formatInt(streakDays)} dias de constância 🔥`}
      subtitle="Seu histórico reúne os registros desses dias."
      cta={{
        label: 'Ver minha evolução no painel',
        href: EMAIL_URLS.dashboard,
      }}
      footerNote="Obrigada por compartilhar esse caminho com a Axia, um dia de cada vez. 🧡"
    >
      <EmailHeroStat
        label="Sequência ativa"
        value={`${formatInt(streakDays)} dias`}
        caption="Dias consecutivos com registros na Axia."
        tone="brand"
      />

      <EmailText>
        No painel, você pode consultar os registros e acompanhar os valores por categoria. É um lugar para olhar seu dinheiro com mais informação.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: Streak90dEmail,
  subject: (data: Record<string, any>) => `${formatInt(data.streakDays ?? 90)} dias de constância na Axia 🔥`,
  displayName: 'Streak 90 dias',
  previewData: { firstName: 'Mariana', streakDays: 90 },
} satisfies TemplateEntry
