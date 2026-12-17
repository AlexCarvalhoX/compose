/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailLayout,
  EmailLink,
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
      preview="Último aviso sobre o plano que você começou a ativar. Sem pressão."
      eyebrow="ÚLTIMO LEMBRETE"
      title={name ? `${name}, uma última passada 🧡` : 'Uma última passada 🧡'}
      subtitle="Este é o último e-mail sobre a escolha do plano que você iniciou. Tudo certo se não for o momento agora."
      cta={{
        label: 'Concluir meu plano',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Mesmo sem ativar um plano pago, seus lançamentos continuam guardados no app no plano Gratuito. Nada é apagado."
    >
      <EmailText>
        Se você só acabou esquecendo no meio da correria, o link abaixo leva direto de onde você parou.
      </EmailText>

      <EmailCallout tone="neutral" title="💬 Prefere receber avisos pelo WhatsApp?">
        Você pode conectar seu número em{' '}
        <EmailLink href={EMAIL_URLS.whatsappSetup}>Configurações do WhatsApp</EmailLink> e acompanhar tudo por lá.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: Email,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, último lembrete do seu plano na Axia 🧡`
      : 'Último lembrete do seu plano na Axia 🧡',
  displayName: 'Checkout abandonado — final +72h',
  previewData: { firstName: 'Mariana' },
} satisfies TemplateEntry
