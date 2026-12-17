/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EMAIL_URLS,
  EmailCallout,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
  formatInt,
} from '../email-brand/index.ts'

const RESOURCE_LABELS: Record<string, string> = {
  whatsapp_count: 'WhatsApp',
  chat_count: 'conversas no Assistente',
  insights_count: 'análises de insights',
  media_count: 'leituras de comprovantes',
  classify_count: 'classificação automática',
  import_count: 'importação de faturas',
}

interface UsageLimitReachedProps {
  name?: string
  resource?: string
  limit?: number
}

const UsageLimitReachedEmail = ({ name, resource, limit }: UsageLimitReachedProps) => {
  const first = firstNameOf(name)
  const resourceLabel = resource ? (RESOURCE_LABELS[resource] || resource) : 'uso de IA'

  return (
    <EmailLayout
      preview={`Sua franquia mensal de ${resourceLabel} chegou a 100%. Veja como liberar mais agora.`}
      eyebrow="LIMITE MENSAL ATINGIDO"
      title={first ? `${first}, sua franquia do mês completou 🧡` : 'Sua franquia do mês completou 🧡'}
      subtitle={`Você aproveitou bem o ${resourceLabel} neste mês.`}
      cta={{
        label: 'Adicionar pacote extra ou ajustar plano',
        href: EMAIL_URLS.settings,
      }}
      footerNote="Sua franquia renova automaticamente na virada do mês. Qualquer dúvida, é só responder este e-mail. 🧡"
    >
      <EmailHeroStat
        label={`Franquia de ${resourceLabel}`}
        value="100% utilizada"
        caption={
          typeof limit === 'number' && limit > 0
            ? `Todas as ${formatInt(limit)} interações incluídas no seu plano neste mês foram utilizadas.`
            : 'A franquia incluída no seu plano neste mês foi totalmente utilizada.'
        }
        tone="brand"
      />

      <EmailCallout tone="warm" title="✅ Seu controle não para">
        Todos os seus lançamentos continuam guardados e você pode seguir registrando despesas e receitas direto pelo aplicativo normalmente.
      </EmailCallout>

      <EmailText>
        Para voltar a usar a IA ainda neste mês sem esperar a renovação, você pode adicionar um pacote extra ou escolher um plano com mais folga.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: UsageLimitReachedEmail,
  subject: (data: Record<string, any>) => {
    const label = data.resource ? (RESOURCE_LABELS[data.resource] || data.resource) : 'uso mensal'
    return `Sua franquia mensal de ${label} completou 🧡`
  },
  displayName: 'Limite de uso atingido',
  previewData: { name: 'Maria', resource: 'whatsapp_count', limit: 30 },
} satisfies TemplateEntry
