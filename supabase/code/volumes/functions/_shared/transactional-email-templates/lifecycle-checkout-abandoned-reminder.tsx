/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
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
      preview="Seu plano na Axia ficou a um passo de ser ativado. Retome quando quiser."
      eyebrow="CONTINUAR ATIVAÇÃO"
      title={name ? `${name}, faltou só um passo 🧡` : 'Faltou só um passo 🧡'}
      subtitle="Sua escolha de plano ainda não foi concluída. Você pode conferir os detalhes e continuar quando quiser."
      cta={{
        label: 'Retomar minha escolha',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Ficou alguma dúvida sobre planos, cartão ou PIX? Basta responder este e-mail que eu te ajudo. 🧡"
    >
      <EmailText>
        Seus lançamentos seguem guardados do jeitinho que você deixou. Quando quiser, abra sua escolha para conferir os detalhes e continuar.
      </EmailText>

      <EmailCallout tone="success" title="🛡️ Garantia de 7 dias">
        Na sua primeira assinatura, você pode testar com tranquilidade: se não fizer sentido nos primeiros 7 dias, devolvemos o valor integral.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: Email,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, faltou só finalizar seu plano na Axia 🧡`
      : 'Faltou só finalizar seu plano da Axia 🧡',
  displayName: 'Checkout abandonado — lembrete +6h',
  previewData: { firstName: 'Mariana' },
} satisfies TemplateEntry
