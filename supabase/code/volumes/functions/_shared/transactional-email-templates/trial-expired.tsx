/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { formatMinPriceCopy } from '../pricing.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailLayout,
  EmailText,
  firstNameOf,
} from '../email-brand/index.ts'

interface TrialExpiredProps {
  firstName?: string
}

const TrialExpiredEmail = ({ firstName }: TrialExpiredProps) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview="Seu período de teste terminou. Seus lançamentos continuam guardados no plano Gratuito."
      eyebrow="FIM DO TESTE GRÁTIS"
      title={name ? `${name}, seu teste grátis terminou 🧡` : 'Seu teste grátis terminou 🧡'}
      subtitle="Seu espaço passou automaticamente para o plano Gratuito. Nada do que você organizou foi apagado."
      cta={{
        label: 'Ativar meu plano',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Se tiver qualquer dúvida sobre os planos, é só responder este e-mail. Estou por aqui. 🧡"
    >
      <EmailCallout tone="neutral" title="✅ O que continua funcionando">
        Seus lançamentos seguem guardados no app e você pode continuar anotando manualmente no plano Gratuito, com até 50 lançamentos por mês, no espaço Pessoal, Casal ou Empresa.
      </EmailCallout>

      <EmailText>
        O WhatsApp e os recursos com IA ficam pausados até você ativar um plano (a partir de <strong>{formatMinPriceCopy()}</strong>). Assim que ativar, tudo volta a funcionar na hora.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: TrialExpiredEmail,
  subject: 'Seu teste grátis na Axia terminou (seus dados continuam guardados) 🧡',
  displayName: 'Trial expirado',
  previewData: { firstName: 'Alex' },
} satisfies TemplateEntry
