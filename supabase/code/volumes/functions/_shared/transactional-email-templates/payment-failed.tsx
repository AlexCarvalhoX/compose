/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailFeatureList,
  EmailLayout,
  EmailText,
} from '../email-brand/index.ts'

interface PaymentFailedProps { planName?: string }

const PaymentFailedEmail = ({ planName }: PaymentFailedProps) => {
  const label = planName || 'Axia'
  return (
    <EmailLayout
      preview={`Não conseguimos processar a cobrança do plano ${label}. Atualize seu pagamento para manter tudo ativo.`}
      eyebrow="AÇÃO NECESSÁRIA · PAGAMENTO"
      title="Não conseguimos processar seu pagamento ⚠️"
      subtitle={`Houve uma recusa na cobrança do seu plano ${label}. Atualizar o meio de pagamento leva menos de 1 minuto.`}
      cta={{
        label: 'Atualizar forma de pagamento',
        href: EMAIL_URLS.settings,
      }}
      footerNote="Acha que houve algum engano? Responda este e-mail que verificamos juntos na hora. 🧡"
    >
      <EmailCallout tone="warning" title="🛡️ Seus dados estão seguros">
        Nada é apagado em caso de falha no pagamento. Você tem um prazo de carência para regularizar sem interromper o WhatsApp e a IA.
      </EmailCallout>

      <EmailText>
        Regularizando agora, você mantém sem pausa:
      </EmailText>

      <EmailFeatureList
        items={[
          { icon: '💬', title: 'Anotações e consultas no WhatsApp' },
          { icon: '📊', title: 'Insights, leitura de faturas e relatórios automáticos' },
          { icon: '🎯', title: 'Metas, sonhos e simuladores completos' },
        ]}
      />
    </EmailLayout>
  )
}

export const template = {
  component: PaymentFailedEmail,
  subject: (data: Record<string, any>) =>
    `Ação necessária: problema no pagamento do plano ${data.planName || 'Axia'} ⚠️`,
  displayName: 'Falha no pagamento',
  previewData: { planName: 'Pessoal' },
} satisfies TemplateEntry
