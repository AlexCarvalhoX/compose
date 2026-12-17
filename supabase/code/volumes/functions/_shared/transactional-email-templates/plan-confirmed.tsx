/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailFeatureList,
  EmailHeroStat,
  EmailLayout,
  EmailText,
} from '../email-brand/index.ts'

interface PlanConfirmedProps { planName?: string }

const PlanConfirmedEmail = ({ planName }: PlanConfirmedProps) => {
  const label = planName || 'Axia'
  return (
    <EmailLayout
      preview={`Plano ${label} confirmado e ativo. WhatsApp, painel completo e IA já liberados.`}
      eyebrow="ASSINATURA ATIVA"
      title={`Plano ${label} ativado ✨`}
      subtitle="Tudo liberado no seu espaço. Agora é só aproveitar a rotina financeira no piloto automático."
      cta={{
        label: 'Abrir meu painel',
        href: EMAIL_URLS.dashboard,
      }}
      footerNote="Precisa ajustar algo no plano ou tirar alguma dúvida? É só responder este e-mail. 🧡"
    >
      <EmailHeroStat
        label="Plano atual"
        value={label}
        caption="Acesso completo liberado no app e no WhatsApp."
        tone="positive"
      />

      <EmailFeatureList
        items={[
          {
            icon: '💬',
            title: 'Axia no WhatsApp',
            description: 'Anote gastos por texto, áudio ou foto de comprovante e consulte seu saldo em segundos.',
          },
          {
            icon: '📊',
            title: 'Painel completo e relatórios',
            description: 'Gráficos por categoria, previsão de fluxo de caixa e resumo mensal automático.',
          },
          {
            icon: '🎯',
            title: 'Metas, sonhos e simuladores',
            description: 'Acompanhe cada objetivo financeiro com clareza de prazo e valor.',
          },
        ]}
      />

      <EmailText muted>
        Você pode consultar detalhes da sua assinatura ou trocar a forma de pagamento a qualquer momento em Configurações.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: PlanConfirmedEmail,
  subject: (data: Record<string, any>) => `Plano ${data.planName || 'Axia'} confirmado e ativo ✨`,
  displayName: 'Confirmação de plano',
  previewData: { planName: 'Pessoal' },
} satisfies TemplateEntry
