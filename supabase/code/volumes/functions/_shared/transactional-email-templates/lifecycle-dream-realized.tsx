/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  formatBRL,
} from '../email-brand/index.ts'

interface DreamRealizedProps {
  goalTitle?: string
  targetAmount?: number
  monthsTaken?: number
  dreamsRealizedCount?: number
}

const DreamRealizedEmail = ({
  goalTitle = 'seu sonho',
  targetAmount = 0,
  monthsTaken = 1,
  dreamsRealizedCount = 1,
}: DreamRealizedProps) => {
  const monthsLabel = monthsTaken === 1 ? '1 mês' : `${monthsTaken} meses`
  const ordinalLine = dreamsRealizedCount > 1
    ? `Este já é o seu ${dreamsRealizedCount}º sonho concluído na Axia.`
    : 'Este foi o seu primeiro sonho concluído na Axia.'

  return (
    <EmailLayout
      preview={`Sonho "${goalTitle}" realizado: ${formatBRL(targetAmount)} acumulados em ${monthsLabel}. ✨`}
      eyebrow="SONHO REALIZADO"
      title={`Você realizou: ${goalTitle} ✨`}
      subtitle={ordinalLine}
      cta={{
        label: 'Criar meu próximo sonho',
        href: EMAIL_URLS.newDream,
      }}
      footerNote="Que bom acompanhar essa conquista com você. Quando quiser, há espaço para o próximo plano. 🧡"
    >
      <EmailHeroStat
        label="Total acumulado"
        value={formatBRL(targetAmount)}
        caption={`Registrado ao longo de ${monthsLabel}.`}
        tone="positive"
      />

      <EmailCallout tone="warm" title="💡 Seu próximo plano">
        Se quiser começar outro objetivo, você escolhe um valor e um prazo que façam sentido para o seu momento.
      </EmailCallout>

      <EmailText>
        Esse objetivo foi concluído. Obrigada por compartilhar essa conquista com a Axia.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: DreamRealizedEmail,
  subject: (data: Record<string, any>) => `Você realizou: ${data.goalTitle || 'seu sonho'} ✨`,
  displayName: 'Sonho realizado',
  previewData: { goalTitle: 'Mochilão Chile', targetAmount: 8000, monthsTaken: 11, dreamsRealizedCount: 3 },
} satisfies TemplateEntry
