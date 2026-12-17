/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailHeroStat,
  EmailLayout,
  EmailText,
} from '../email-brand/index.ts'

interface PlanChangedProps { planName?: string; action?: string }

const PlanChangedEmail = ({ planName, action }: PlanChangedProps) => {
  const isUpgrade = action === 'upgrade'
  const label = planName || 'Axia'

  return (
    <EmailLayout
      preview={
        isUpgrade
          ? `Seu espaço agora está no plano ${label}, com mais capacidade e recursos liberados.`
          : `Alteração confirmada: seu plano na Axia agora é ${label}.`
      }
      eyebrow={isUpgrade ? 'UPGRADE CONFIRMADO' : 'PLANO ATUALIZADO'}
      title={isUpgrade ? `Mais capacidade liberada ✨` : `Seu plano agora é ${label} 🧡`}
      subtitle={
        isUpgrade
          ? `O plano ${label} já está valendo no seu espaço com todos os novos limites disponíveis.`
          : `A mudança para o plano ${label} foi concluída e já está em vigor.`
      }
      cta={{
        label: isUpgrade ? 'Explorar meu espaço' : 'Acessar meu painel',
        href: EMAIL_URLS.dashboard,
      }}
      footerNote="Se precisar ajustar novamente ou tirar qualquer dúvida, é só responder este e-mail. 🧡"
    >
      <EmailHeroStat
        label="Plano vigente"
        value={label}
        caption={
          isUpgrade
            ? 'Nova franquia de unidades de IA e recursos ampliados já ativos.'
            : 'Todo o seu histórico financeiro segue intacto no seu espaço.'
        }
        tone={isUpgrade ? 'positive' : 'brand'}
      />

      <EmailText>
        {isUpgrade
          ? 'Você já pode usar sua nova franquia mensal de IA no WhatsApp, nas análises do painel e nas importações de fatura.'
          : 'Sua franquia mensal e recursos acompanham o novo plano escolhido. Quando quiser ampliar novamente, é só ajustar em Configurações.'}
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: PlanChangedEmail,
  subject: (data: Record<string, any>) =>
    data.action === 'upgrade'
      ? `Upgrade confirmado: plano ${data.planName || 'Axia'} ativo ✨`
      : `Plano atualizado para ${data.planName || 'Axia'} 🧡`,
  displayName: 'Alteração de plano',
  previewData: { planName: 'Pessoal+', action: 'upgrade' },
} satisfies TemplateEntry
