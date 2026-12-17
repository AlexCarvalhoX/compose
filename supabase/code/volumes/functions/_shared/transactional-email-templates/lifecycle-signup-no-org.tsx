/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { EMAIL_URLS, EmailCallout, EmailLayout, EmailText, firstNameOf } from '../email-brand/index.ts'

interface Props {
  firstName?: string
}

// Mesmo fato do WhatsApp `renderSignupNoOrg` (lifecycle/templates.ts), sem
// citar o WhatsApp: vai para quem não confirmou número.
const SignupNoOrgEmail = ({ firstName }: Props) => {
  const name = firstNameOf(firstName)
  return (
    <EmailLayout
      preview="Falta só um toque: dizer se a Axia é pra você, pra vocês dois ou pra sua empresa."
      eyebrow="FALTA SÓ UM TOQUE"
      title={name ? `Oi, ${name}! Sua conta já está criada 👋` : 'Sua conta já está criada 👋'}
      subtitle="Falta só dizer se a Axia é pra você, pra vocês dois ou pra sua empresa."
      cta={{ label: 'Continuar cadastro', href: `${EMAIL_URLS.app}/onboarding` }}
      footerNote="Começar não tem custo e não pede cartão. 🧡"
    >
      <EmailCallout tone="warm" title="Depois disso, é do jeito que sair">
        Um gasto escrito ("café 12"), um áudio ou a foto do cupom: a Axia anota e organiza por você.
      </EmailCallout>
      <EmailText>Leva menos de um minuto e o que você escolher dá pra mudar depois.</EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: SignupNoOrgEmail,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, falta só um toque para começar na Axia`
      : 'Falta só um toque para começar na Axia',
  displayName: 'Cadastro sem espaço',
  previewData: { firstName: 'Mariana' },
} satisfies TemplateEntry
