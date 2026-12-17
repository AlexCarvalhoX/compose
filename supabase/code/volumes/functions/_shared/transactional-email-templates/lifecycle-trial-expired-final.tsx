/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { formatMinPriceCopy } from '../pricing.ts'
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
      preview="Você segue no plano Gratuito, com todos os lançamentos guardados. Último aviso sobre planos."
      eyebrow="ÚLTIMA MENSAGEM SOBRE PLANOS"
      title={name ? `${name}, porta sempre aberta 🧡` : 'Porta sempre aberta 🧡'}
      subtitle="Este é o último e-mail sobre planos após o fim do seu teste grátis. Prometo não insistir."
      cta={{
        label: 'Ver planos da Axia',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Tudo bem se não for o momento agora. Obrigado pelo tempo que você passou por aqui e sucesso com suas finanças. 🧡"
    >
      <EmailCallout tone="neutral" title="✅ Seu espaço continua disponível">
        Faz uma semana que seu teste terminou. Você segue no plano Gratuito, anotando pelo aplicativo, e tudo o que lançou continua guardado. Nada foi apagado.
      </EmailCallout>

      <EmailText>
        Se em qualquer momento quiser voltar a anotar pelo WhatsApp (texto, áudio ou foto) e usar a IA da Axia, os planos começam em <strong>{formatMinPriceCopy()}</strong>.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: Email,
  subject: (data: Record<string, any>) =>
    data.firstName
      ? `${firstNameOf(data.firstName)}, uma última mensagem sobre seu teste 🧡`
      : 'Uma última mensagem sobre seu teste 🧡',
  displayName: 'Trial expirado — final D+7',
  previewData: { firstName: 'Mariana' },
} satisfies TemplateEntry
