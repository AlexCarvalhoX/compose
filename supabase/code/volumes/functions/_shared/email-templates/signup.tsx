/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import {
  EmailCallout,
  EmailLayout,
  EmailLink,
  EmailText,
} from '../email-brand/index.ts'

interface SignupEmailProps {
  siteName: string
  siteUrl: string
  recipient: string
  confirmationUrl: string
}

export const SignupEmail = ({ recipient, confirmationUrl }: SignupEmailProps) => (
  <EmailLayout
    preview="Confirme e já mande seu primeiro gasto: áudio, foto do cupom ou texto."
    eyebrow="CONFIRMAÇÃO DE CADASTRO"
    title="Falta um toque para sua Axia começar"
    subtitle={'Confirme seu e-mail e já mande o primeiro gasto: um áudio, uma foto do cupom ou um texto como "mercado 87". Eu anoto com categoria e te mostro para onde o dinheiro está indo.'}
    cta={{
      label: 'Confirmar e começar',
      href: confirmationUrl,
      fallbackText: 'Ou cole este endereço no navegador:',
    }}
    footerNote="Não foi você quem criou esta conta? Pode ignorar este e-mail com segurança. Sem a confirmação acima, nada é ativado."
  >
    <EmailText>
      Endereço a confirmar: <EmailLink href={`mailto:${recipient}`}>{recipient}</EmailLink>.
    </EmailText>

    <EmailCallout tone="warm" title="⏱️ Link válido por 1 hora">
      Depois de ativar, você já pode entrar no painel e, se quiser, conectar seu WhatsApp para anotar gastos por mensagem, áudio ou foto.
    </EmailCallout>
  </EmailLayout>
)

export default SignupEmail
