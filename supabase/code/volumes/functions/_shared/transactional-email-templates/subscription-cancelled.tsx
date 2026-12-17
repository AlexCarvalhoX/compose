/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailLayout,
  EmailText,
} from '../email-brand/index.ts'

interface SubscriptionCancelledProps { planName?: string }

const SubscriptionCancelledEmail = ({ planName }: SubscriptionCancelledProps) => {
  const label = planName || 'Axia'
  return (
    <EmailLayout
      preview={`Cancelamento do plano ${label} confirmado. Seus lançamentos continuam guardados no plano Gratuito.`}
      eyebrow="CANCELAMENTO CONFIRMADO"
      title="Sua assinatura foi cancelada 🧡"
      subtitle={`Confirmamos o encerramento da cobrança recorrente do plano ${label}.`}
      cta={{
        label: 'Reativar quando quiser',
        href: EMAIL_URLS.reactivate,
      }}
      footerNote="Se quiser compartilhar o que motivou o cancelamento, basta responder este e-mail. Lemos cada mensagem com carinho. 🧡"
    >
      <EmailCallout tone="neutral" title="✅ Nada do seu histórico foi apagado">
        Seus lançamentos continuam guardados no app e seu espaço segue ativo no <strong>plano Gratuito</strong> (até 50 lançamentos manuais por mês). A exclusão de dados só acontece se você solicitar.
      </EmailCallout>

      <EmailText>
        O WhatsApp e os recursos de IA ficam pausados sem novas cobranças. Se decidir voltar no futuro, basta escolher um plano novamente que tudo retoma de onde você parou.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: SubscriptionCancelledEmail,
  subject: 'Assinatura cancelada (seus dados continuam guardados na Axia) 🧡',
  displayName: 'Cancelamento de assinatura',
  previewData: { planName: 'Pessoal' },
} satisfies TemplateEntry
