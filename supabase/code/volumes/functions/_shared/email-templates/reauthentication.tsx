/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import {
  EmailCallout,
  EmailCodeBox,
  EmailLayout,
} from '../email-brand/index.ts'

interface ReauthenticationEmailProps { token: string }

export const ReauthenticationEmail = ({ token }: ReauthenticationEmailProps) => (
  <EmailLayout
    preview={`${token} é o seu código de segurança na Axia.`}
    eyebrow="VERIFICAÇÃO DE SEGURANÇA"
    title="Confirme que é você 🔒"
    subtitle="Digite o código abaixo para concluir a ação sensível na sua conta Axia."
    footerNote="Este código expira em poucos minutos. Se você não iniciou essa ação, ignore este e-mail."
  >
    <EmailCodeBox code={token} hint="Uso único · expira em poucos minutos" />

    <EmailCallout tone="neutral" title="🛡️ Proteção da sua conta">
      Nunca informe este código para terceiros. A Axia nunca pede códigos de segurança por WhatsApp ou telefone.
    </EmailCallout>
  </EmailLayout>
)

export default ReauthenticationEmail
