/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { formatMinPriceCopy } from '../pricing.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailFeatureList,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
} from '../email-brand/index.ts'

interface TrialExpiringProps {
  daysLeft?: number
  firstName?: string
}

const copyFor = (days: number) => {
  if (days <= 1) {
    return {
      eyebrow: 'ÚLTIMO DIA DO TESTE GRÁTIS',
      preview: 'Hoje termina seu teste grátis na Axia. Escolha seu plano para manter o WhatsApp e a IA ativos.',
      heading: 'Hoje é o último dia do seu teste grátis ⏰',
      statValue: 'Último dia',
      statCaption: 'Depois de hoje, o espaço segue no plano Gratuito e o WhatsApp com IA fica pausado.',
      subject: 'Hoje é o último dia do seu teste grátis na Axia 🧡',
    }
  }
  if (days <= 3) {
    return {
      eyebrow: 'SEU TESTE GRÁTIS ESTÁ TERMINANDO',
      preview: `Faltam ${days} dias do seu teste grátis na Axia. Planos a partir de ${formatMinPriceCopy()}.`,
      heading: `Faltam ${days} dias do seu teste grátis ⏰`,
      statValue: `${days} dias restantes`,
      statCaption: 'Escolha seu plano quando quiser para continuar sem interrupção no WhatsApp e na IA.',
      subject: `Faltam ${days} dias do seu teste grátis na Axia 🧡`,
    }
  }
  return {
    eyebrow: 'AVISO DO SEU TESTE GRÁTIS',
    preview: `Seu teste grátis na Axia termina em ${days} dias. Planos a partir de ${formatMinPriceCopy()}.`,
    heading: `Seu teste grátis termina em ${days} dias 🧡`,
    statValue: `${days} dias restantes`,
    statCaption: 'Tudo o que você lançou continua guardado com segurança, sem risco de perder nada.',
    subject: `Seu teste grátis na Axia termina em ${days} dias 🧡`,
  }
}

const TrialExpiringEmail = ({ daysLeft, firstName }: TrialExpiringProps) => {
  const days = daysLeft ?? 3
  const name = firstNameOf(firstName)
  const c = copyFor(days)

  return (
    <EmailLayout
      preview={c.preview}
      eyebrow={c.eyebrow}
      title={name ? `${name}, ${c.heading.charAt(0).toLowerCase()}${c.heading.slice(1)}` : c.heading}
      subtitle="Passando com antecedência para você decidir com calma se quer manter a Axia completa na sua rotina."
      cta={{
        label: 'Escolher meu plano',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Se você não ativar um plano, nada é apagado: seus lançamentos continuam guardados no plano Gratuito pelo app. Qualquer dúvida, é só responder este e-mail. 🧡"
    >
      <EmailHeroStat
        label="Tempo restante no teste"
        value={c.statValue}
        caption={c.statCaption}
        tone="brand"
      />

      <EmailText>
        Com um plano ativo (a partir de <strong>{formatMinPriceCopy()}</strong>), você segue com tudo liberado:
      </EmailText>

      <EmailFeatureList
        items={[
          {
            icon: '💬',
            title: 'Lançamentos por WhatsApp',
            description: 'Texto, áudio e foto de comprovante anotados e categorizados na hora.',
          },
          {
            icon: '📄',
            title: 'Leitura automática de faturas e insights',
            description: 'Acompanhe tendências, alertas de orçamento e resumo do mês sem trabalho manual.',
          },
          {
            icon: '🎯',
            title: 'Sonhos, metas e simuladores completos',
            description: 'Planeje seus objetivos com números reais do seu fluxo financeiro.',
          },
        ]}
      />

      <EmailCallout tone="success" title="🛡️ Garantia total de 7 dias">
        Você pode pagar com cartão ou PIX. Se não fizer sentido para você nos primeiros 7 dias após a primeira assinatura, devolvemos o valor integral.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: TrialExpiringEmail,
  subject: (data: Record<string, any>) => copyFor(data.daysLeft ?? 3).subject,
  displayName: 'Trial expirando',
  previewData: { daysLeft: 2, firstName: 'Alex' },
} satisfies TemplateEntry
