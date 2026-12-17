/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { EMAIL_URLS, EmailLayout, EmailText, firstNameOf, formatInt } from '../email-brand/index.ts'

interface Props {
  firstName?: string
  entriesCount?: number
}

// Mesmo fato do WhatsApp `renderInactivityD14` (lifecycle/templates.ts).
const InactivityD14Email = ({ firstName, entriesCount }: Props) => {
  const name = firstNameOf(firstName)
  const kept = entriesCount && entriesCount > 0
    ? `Seus ${formatInt(entriesCount)} ${entriesCount === 1 ? 'lançamento continua guardado' : 'lançamentos continuam guardados'} no app, nada se perdeu.`
    : 'Tudo o que você já registrou continua guardado no app, nada se perdeu.'
  return (
    <EmailLayout
      preview={kept}
      eyebrow="SEUS DADOS CONTINUAM AQUI"
      title={name ? `${name}, seus dados continuam aqui 🧡` : 'Seus dados continuam aqui 🧡'}
      subtitle={kept}
      cta={{ label: 'Voltar pra Axia', href: EMAIL_URLS.dashboard }}
    >
      <EmailText>Quando quiser retomar, abra o painel e faça uma nova anotação, do seu jeito. 🧡</EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: InactivityD14Email,
  subject: (data: Record<string, any>) =>
    data.firstName ? `${firstNameOf(data.firstName)}, seus dados continuam aqui 🧡` : 'Seus dados continuam aqui 🧡',
  displayName: 'Inatividade 14 dias',
  previewData: { firstName: 'Mariana', entriesCount: 42 },
} satisfies TemplateEntry
