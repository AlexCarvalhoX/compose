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

interface UsageWarningProps {
  name?: string
  resource?: string
  used?: number
  current?: number
  limit?: number
}

const resolveUsed = (data: { used?: number; current?: number }) =>
  typeof data.used === 'number' ? data.used : typeof data.current === 'number' ? data.current : undefined

const UsageWarningEmail = ({ name, resource, used, current, limit }: UsageWarningProps) => {
  const first = firstNameOf(name)
  const usedVal = resolveUsed({ used, current })
  const resourceLabel = resource ? (RESOURCE_LABELS[resource] || resource) : 'uso de IA'
  const pct = usedVal !== undefined && limit && limit > 0 ? Math.min(100, Math.round((usedVal / limit) * 100)) : 80
  const remaining = usedVal !== undefined && limit && limit > 0 ? Math.max(0, limit - usedVal) : null

  return (
    <EmailLayout
      preview={`Você atingiu ${pct}% do limite mensal de ${resourceLabel} na Axia.`}
      eyebrow="ACOMPANHAMENTO DE USO"
      title={first ? `${first}, você já usou ${pct}% do mês 📊` : `Você já usou ${pct}% do mês 📊`}
      subtitle={`Bom sinal de que você está mantendo tudo em dia no ${resourceLabel}.`}
      cta={{
        label: 'Ver plano e pacotes extras',
        href: EMAIL_URLS.settings,
      }}
      footerNote="Sua franquia renova automaticamente na virada do mês. Qualquer dúvida, é só responder este e-mail. 🧡"
    >
      <EmailHeroStat
        label={`Uso de ${resourceLabel}`}
        value={`${pct}% utilizado`}
        caption={
          usedVal !== undefined && limit
            ? `${formatInt(usedVal)} de ${formatInt(limit)} interações usadas neste mês${remaining !== null ? ` (restam ${formatInt(remaining)})` : ''}.`
            : 'Você está perto do limite mensal do seu plano atual.'
        }
        tone="brand"
      />

      <EmailCallout tone="warning" title="⏰ Para não parar no meio do mês">
        Se precisar de mais fôlego antes da virada do mês, você pode adicionar um pacote extra ou ajustar seu plano direto em Configurações.
      </EmailCallout>

      <EmailText>
        Mesmo que o limite de IA acabe, seus lançamentos manuais no app continuam funcionando normalmente.
      </EmailText>
    </EmailLayout>
  )
}

export const template = {
  component: UsageWarningEmail,
  subject: (data: Record<string, any>) => {
    const label = data.resource ? (RESOURCE_LABELS[data.resource] || data.resource) : 'uso mensal'
    const usedVal = resolveUsed(data)
    const pct = usedVal !== undefined && data.limit ? Math.min(100, Math.round((usedVal / data.limit) * 100)) : 80
    return `Você já usou ${pct}% de ${label} este mês 📊`
  },
  displayName: 'Aviso de uso (80%)',
  previewData: { name: 'Maria', resource: 'whatsapp_count', used: 24, limit: 30 },
} satisfies TemplateEntry
