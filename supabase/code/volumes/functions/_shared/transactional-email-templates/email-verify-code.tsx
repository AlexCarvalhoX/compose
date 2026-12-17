/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailCodeBox,
  EmailLayout,
  firstNameOf,
} from '../email-brand/index.ts'

interface Props {
  name?: string
  code?: string
}

const EmailVerifyCodeEmail = ({ name, code }: Props) => {
  const first = firstNameOf(name)
  const safeCode = code || '000000'

  return (
    <EmailLayout
      preview={`${safeCode} é o seu código de confirmação na Axia (válido por 10 minutos).`}
      eyebrow="CONFIRMAÇÃO DE E-MAIL"
      title={first ? `${first}, confirme seu e-mail 🔐` : 'Confirme seu e-mail 🔐'}
      subtitle="Digite o código abaixo no aplicativo para garantir que recibos, alertas e avisos de cobrança sempre cheguem até você."
      footerNote="Se você não solicitou este código, pode ignorar este e-mail com segurança."
    >
      <EmailCodeBox code={safeCode} hint="Válido por 10 minutos · uso único" />

      <EmailCallout tone="neutral" title="🔒 Dica de segurança">
        Nunca compartilhe este código com terceiros. A equipe da Axia jamais pede códigos de confirmação por mensagem ou telefone.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: EmailVerifyCodeEmail,
  subject: (data: Record<string, any>) => `${data.code || 'Seu código'} é seu código de confirmação na Axia`,
  displayName: 'Código de confirmação de e-mail',
  previewData: { name: 'Maria', code: '318204' },
} satisfies TemplateEntry
