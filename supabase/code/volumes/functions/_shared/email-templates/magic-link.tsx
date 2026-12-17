/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import { EmailCallout, EmailLayout, EmailText } from '../email-brand/index.ts'

interface MagicLinkEmailProps { siteName: string; confirmationUrl: string }

export const MagicLinkEmail = ({ confirmationUrl }: MagicLinkEmailProps) => (
  <EmailLayout
    preview="Toque para entrar na sua conta Axia sem digitar senha."
    eyebrow="ACESSO RÁPIDO"
    title="Seu link de acesso está pronto ⚡"
    subtitle="Entre direto no seu espaço da Axia com um único toque, sem precisar digitar senha."
    cta={{
      label: 'Entrar na Axia agora',
      href: confirmationUrl,
      fallbackText: 'Se preferir, copie e abra este link:',
    }}
    footerNote="Se você não pediu este acesso, pode ignorar este e-mail com segurança."
  >
    <EmailText>
      Este link funciona uma única vez e expira em breve para proteger a sua conta.
    </EmailText>

    <EmailCallout tone="neutral" title="🔒 Uso pessoal e intransferível">
      Não encaminhe este e-mail. Qualquer pessoa com este link poderia entrar na sua conta enquanto ele estiver válido.
    </EmailCallout>
  </EmailLayout>
)

export default MagicLinkEmail
