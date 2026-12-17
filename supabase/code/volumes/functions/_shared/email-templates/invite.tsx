/// <reference types="npm:@types/react@18.3.1" />

import * as React from 'npm:react@18.3.1'
import {
  EmailFeatureList,
  EmailLayout,
  EmailLink,
  EmailText,
} from '../email-brand/index.ts'

interface InviteEmailProps { siteName: string; siteUrl: string; confirmationUrl: string }

export const InviteEmail = ({ siteUrl, confirmationUrl }: InviteEmailProps) => (
  <EmailLayout
    preview="Você recebeu um convite para acessar um espaço compartilhado na Axia."
    eyebrow="CONVITE PARA ESPAÇO"
    title="Você recebeu um convite 🤝"
    subtitle="Alguém convidou você para acompanhar as finanças juntos na Axia."
    cta={{
      label: 'Aceitar convite',
      href: confirmationUrl,
      fallbackText: 'Se preferir, abra este link:',
    }}
    footerNote="Se você não esperava este convite, pode ignorar este e-mail com segurança."
  >
    <EmailText>
      Ao aceitar, o espaço compartilhado é adicionado à sua conta na{' '}
      <EmailLink href={siteUrl}>Axia</EmailLink> sem mexer no seu espaço pessoal.
    </EmailText>

    <EmailFeatureList
      items={[
        { icon: '💬', title: 'Lançamentos por WhatsApp', description: 'Registre gastos por texto, áudio ou foto em segundos.' },
        { icon: '📊', title: 'Visão clara e em tempo real', description: 'Contas, cartões e metas organizados no mesmo lugar.' },
      ]}
    />
  </EmailLayout>
)

export default InviteEmail
