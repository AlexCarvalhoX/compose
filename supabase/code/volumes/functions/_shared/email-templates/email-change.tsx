/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
  EmailText,
} from '../email-brand/index.ts'

interface EmailChangeEmailProps { siteName: string; oldEmail?: string; email: string; newEmail: string; confirmationUrl: string }

export const EmailChangeEmail = ({ oldEmail, email, newEmail, confirmationUrl }: EmailChangeEmailProps) => (
  <EmailLayout
    preview={`Confirme a troca do seu e-mail na Axia para ${newEmail || email}.`}
    eyebrow="ATUALIZAÇÃO DE E-MAIL"
    title="Confirme seu novo e-mail ✉️"
    subtitle="Recebemos um pedido para atualizar o endereço de acesso da sua conta na Axia."
    cta={{
      label: 'Confirmar novo e-mail',
      href: confirmationUrl,
      fallbackText: 'Se preferir, abra este link:',
    }}
    footerNote="Se você não solicitou esta troca, não clique no botão acima e altere sua senha no aplicativo."
  >
    <EmailMetricTable
      rows={[
        { label: 'E-mail atual', value: oldEmail || email },
        { label: 'Novo e-mail', value: newEmail || email, bold: true, dividerTop: true },
      ]}
    />

    <EmailText>
      Após confirmar, todos os avisos de cobrança, recibos e alertas passarão a chegar no novo endereço.
    </EmailText>

    <EmailCallout tone="warning" title="🛡️ Não reconhece este pedido?">
      Basta ignorar este e-mail. Sem a confirmação, o endereço da sua conta continua inalterado.
    </EmailCallout>
  </EmailLayout>
)

export default EmailChangeEmail
