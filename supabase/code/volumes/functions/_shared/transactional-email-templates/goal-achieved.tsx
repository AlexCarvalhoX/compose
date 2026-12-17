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

interface GoalAchievedProps {
  goalTitle?: string
  targetAmount?: number
}

const GoalAchievedEmail = ({
  goalTitle = 'Minha meta',
  targetAmount = 0,
}: GoalAchievedProps) => (
  <EmailLayout
    preview={`Meta "${goalTitle}" alcançada${targetAmount > 0 ? `: ${formatBRL(targetAmount)} concluídos` : ''}. 🎯`}
    eyebrow="META ALCANÇADA"
    title="Você conseguiu! 🎯"
    subtitle={`A meta "${goalTitle}" chegou a 100%. Pouca gente sustenta a disciplina que você manteve até aqui.`}
    cta={{
      label: 'Planejar meu próximo sonho',
      href: EMAIL_URLS.dreams,
    }}
    footerNote="Cada objetivo concluído prova que você está no comando do seu dinheiro. 🧡"
  >
    {targetAmount > 0 ? (
      <EmailHeroStat
        label={goalTitle}
        value={formatBRL(targetAmount)}
        caption="100% da meta concluída."
        tone="positive"
      />
    ) : null}

    <EmailText>
      Vale comemorar essa conquista de verdade. Quando quiser transformar o próximo plano em meta real, eu te ajudo a acompanhar cada passo.
    </EmailText>

    <EmailCallout tone="warm" title="💡 Dica para o próximo passo">
      Use os simuladores da Axia para estimar em quantos meses você chega no próximo objetivo aproveitando o ritmo que já construiu.
    </EmailCallout>
  </EmailLayout>
)

export const template = {
  component: GoalAchievedEmail,
  subject: (data: Record<string, any>) => `Meta alcançada: "${data.goalTitle || 'Seu objetivo'}" 🎯`,
  displayName: 'Meta atingida',
  previewData: { goalTitle: 'Viagem para Europa', targetAmount: 15000 },
} satisfies TemplateEntry
