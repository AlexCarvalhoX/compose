/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailFeatureList,
  EmailLayout,
  EmailText,
  firstNameOf,
} from '../email-brand/index.ts'

interface WelcomeProps { name?: string }

const WelcomeEmail = ({ name }: WelcomeProps) => {
  const first = firstNameOf(name)
  return (
    <EmailLayout
      preview="Seu espaço na Axia está pronto: anote no WhatsApp e veja tudo organizado no painel."
      eyebrow="BOAS-VINDAS"
      title={first ? `Que bom ter você aqui, ${first} 🧡` : 'Que bom ter você na Axia 🧡'}
      subtitle="Cuidar do dinheiro fica muito mais leve quando você não precisa de planilha nem perder tempo categorizando tudo na mão."
      cta={{
        label: 'Abrir meu painel agora',
        href: EMAIL_URLS.dashboard,
      }}
      footerNote="Qualquer dúvida nos primeiros passos, é só responder este e-mail. Estou por aqui. 🧡"
    >
      <EmailText>
        Seu espaço já está liberado. A partir de hoje, você pode usar a Axia do jeito mais natural para a sua rotina:
      </EmailText>

      <EmailFeatureList
        items={[
          {
            icon: '💬',
            title: 'Anote pelo WhatsApp em segundos',
            description: 'Mande texto, áudio ou foto do comprovante, como "almoço 45 no cartão", e eu organizo categoria, data e fatura automaticamente.',
          },
          {
            icon: '📊',
            title: 'Enxergue o mês inteiro com clareza',
            description: 'Receitas, despesas, faturas de cartão e previsão de saldo reunidos em um painel limpo e direto.',
          },
          {
            icon: '🎯',
            title: 'Tire seus sonhos do papel',
            description: 'Defina metas reais e acompanhe o progresso mês a mês sem complicação.',
          },
        ]}
      />

      <EmailCallout tone="warm" title="⚡ Comece em 10 segundos">
        Conecte seu WhatsApp nas configurações e mande um áudio contando seus gastos do dia ou a foto de um cupom. Eu separo cada gasto e organizo por você.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: WelcomeEmail,
  subject: (data: Record<string, any>) => {
    const first = firstNameOf(data.name)
    return first ? `${first}, seu espaço na Axia está pronto 🧡` : 'Seu espaço na Axia está pronto 🧡'
  },
  displayName: 'Boas-vindas',
  previewData: { name: 'Alex' },
} satisfies TemplateEntry
