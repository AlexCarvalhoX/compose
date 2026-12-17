/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
} from '../email-brand/index.ts'

type Severity = 'warning' | 'critical'

interface Props {
  signalLabel?: string   // "Conexões", "Deadlocks", etc
  signalKey?: string     // "connections" | "deadlocks" | ...
  severity?: Severity
  value?: string         // "42/60" ou "5"
  threshold?: string     // "42" ou "5"
  suggestedTier?: string // "Small"
  occurredAt?: string    // pt-BR formatted string
  adminUrl?: string
}

const isCritical = (s?: string) => s === 'critical'

const introFor = (severity?: Severity, signalLabel?: string) =>
  isCritical(severity)
    ? `O sinal ${signalLabel || 'monitorado'} do banco cruzou o limite crítico. Vale abrir o painel agora e avaliar se é hora de subir o tier.`
    : `O sinal ${signalLabel || 'monitorado'} do banco cruzou o limite de alerta. Nada urgente, mas é bom acompanhar de perto.`

const previewFor = (severity?: Severity, signalLabel?: string) =>
  isCritical(severity)
    ? `Crítico: ${signalLabel || 'sinal'} do banco em nível alto.`
    : `Alerta: ${signalLabel || 'sinal'} do banco fora da faixa normal.`

const DbHealthAlertEmail = ({
  signalLabel,
  severity,
  value,
  threshold,
  suggestedTier,
  occurredAt,
  adminUrl,
}: Props) => {
  const critical = isCritical(severity)
  const rows = [
    { label: 'Sinal', value: signalLabel || '—', bold: true },
    { label: 'Severidade', value: critical ? 'Crítico' : 'Alerta', bold: true },
    { label: 'Valor atual', value: value || '—' },
    { label: 'Limite', value: threshold || '—' },
    ...(suggestedTier ? [{ label: 'Sugestão', value: suggestedTier }] : []),
    { label: 'Detectado em', value: occurredAt || '—' },
  ]

  return (
    <EmailLayout
      variant="internal"
      preview={previewFor(severity, signalLabel)}
      eyebrow="ALERTA INTERNO · SAÚDE DO BANCO"
      title={`${critical ? '🚨' : '⚠️'} Banco: ${signalLabel || 'alerta'} ${critical ? 'crítico' : 'elevado'}`}
      subtitle={introFor(severity, signalLabel)}
      cta={adminUrl ? { label: 'Abrir painel de saúde', href: adminUrl } : undefined}
      footerNote="Este alerta é enviado no máximo uma vez a cada 6 horas por sinal e severidade. Quando normalizar, resolve silenciosamente."
    >
      <EmailMetricTable rows={rows} tone={critical ? 'danger' : 'warm'} />

      <EmailCallout tone="success" title="Sem alteração automática de custo">
        Qualquer ajuste de capacidade continua exigindo sua aprovação explícita no painel.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: DbHealthAlertEmail,
  subject: (data: Record<string, any>) => {
    const severity: string = data?.severity || 'warning'
    const label = data?.signalLabel || 'banco'
    return isCritical(severity)
      ? `[Axia] 🚨 Banco crítico — ${label}`
      : `[Axia] ⚠️ Banco em alerta — ${label}`
  },
  displayName: 'Alerta: Saúde do Banco',
  previewData: {
    signalLabel: 'Conexões',
    signalKey: 'connections',
    severity: 'critical',
    value: '58/60',
    threshold: '90%',
    suggestedTier: 'Small',
    occurredAt: '20/07/2026 09:15',
    adminUrl: 'https://app-axia.com.br/admin/saude-banco',
  },
} satisfies TemplateEntry
