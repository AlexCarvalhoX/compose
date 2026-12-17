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

interface Props {
  firstName?: string
}

const Email = ({ firstName }: Props) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview="Seu período de teste terminou. Seus lançamentos seguem guardados no plano Gratuito."
      eyebrow="SEU TESTE TERMINOU"
      title={name ? `${name}, seu teste grátis terminou 🧡` : 'Seu teste grátis terminou 🧡'}
      subtitle="Seu espaço passou para o plano Gratuito e tudo o que você anotou continua intacto."
      cta={{
        label: 'Escolher meu plano',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Qualquer dúvida sobre os planos ou pagamento, basta responder este e-mail. Estou por aqui. 🧡"
    >
      <EmailCallout tone="neutral" title="✅ Tudo preservado no plano Gratuito">
        Você continua acessando seu painel e lançando manualmente pelo aplicativo, sem perder nenhum dado. O WhatsApp e os recursos com IA ficam pausados até você ativar um plano.
      </EmailCallout>

      <EmailText>
        Para ter o WhatsApp (texto, áudio e foto) e a inteligência artificial de volta na sua rotina, os planos começam em <strong>{formatMinPriceCopy()}</strong>.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: Email,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, seu teste grátis na Axia terminou 🧡`
      : 'Seu teste grátis na Axia terminou 🧡',
  displayName: 'Trial expirado — lembrete D+1',
  previewData: { firstName: 'Mariana' },
} satisfies TemplateEntry
