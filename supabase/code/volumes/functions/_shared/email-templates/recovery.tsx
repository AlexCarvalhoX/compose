/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import {
  EmailCallout,
  EmailCodeBox,
  EmailLayout,
  EmailText,
} from '../email-brand/index.ts'

interface RecoveryEmailProps { siteName: string; confirmationUrl: string; token?: string }

export const RecoveryEmail = ({ confirmationUrl, token }: RecoveryEmailProps) => (
  <EmailLayout
    preview={`Pedido de redefinição de senha na Axia${token ? `: código ${token}` : '.'}`}
    eyebrow="SEGURANÇA DA CONTA"
    title="Redefinir sua senha 🔐"
    subtitle="Recebemos um pedido para trocar a senha da sua conta na Axia."
    cta={{
      label: 'Criar nova senha',
      href: confirmationUrl,
      fallbackText: 'Se preferir, abra este link:',
    }}
    footerNote="Se você não pediu essa troca, pode ignorar este e-mail com tranquilidade. Sua senha atual continua funcionando."
  >
    <EmailText>
      O jeito mais rápido é tocar no botão abaixo. Se estiver no aplicativo, você também pode copiar o código de verificação <strong>inteiro</strong> e colar na tela de recuperação.
    </EmailText>

    {token ? <EmailCodeBox code={token} hint="Válido por 1 hora · uso único" /> : null}

    <EmailCallout tone="neutral" title="🔒 Segurança em primeiro lugar">
      Nunca compartilhe este código nem este link com ninguém. A Axia jamais pede sua senha por mensagem ou telefone.
    </EmailCallout>
  </EmailLayout>
)

export default RecoveryEmail
