/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
  EmailText,
} from '../email-brand/index.ts'

/**
 * Alerta interno de queda da IA (gateway/Google).
 * Os fatos vêm do incidente aberto pelo vigia do banco (`ai_gateway_watch`).
 */
interface Props {
  kind?: 'down' | 'still_down' | 'recovered'
  isProbe?: boolean
  reason?: string
  action?: string
  lastError?: string
  openedAt?: string
  resolvedAt?: string
  durationLabel?: string
  failureCount?: number
  affectedOrgs?: number
  models?: string
  operations?: string
  adminUrl?: string
}

function heading(kind: Props['kind']): string {
  if (kind === 'recovered') return '✅ IA voltou a funcionar'
  if (kind === 'still_down') return '🚨 IA ainda fora do ar'
  return '🚨 IA fora do ar'
}

const AiGatewayAlertEmail = ({
  kind = 'down',
  isProbe,
  reason,
  action,
  lastError,
  openedAt,
  resolvedAt,
  durationLabel,
  failureCount,
  affectedOrgs,
  models,
  operations,
  adminUrl,
}: Props) => {
  const recovered = kind === 'recovered'
  const title = `${isProbe ? '[Teste] ' : ''}${heading(kind)}`
  const rows = [
    { label: 'Motivo', value: reason || '—', bold: true },
    { label: 'Começou em', value: `${openedAt || '—'} (Brasília)` },
    ...(recovered ? [{ label: 'Voltou em', value: `${resolvedAt || '—'} (Brasília)` }] : []),
    ...(durationLabel ? [{ label: 'Tempo fora', value: durationLabel }] : []),
    { label: 'Falhas registradas', value: String(failureCount ?? '—') },
    { label: 'Espaços afetados', value: String(affectedOrgs ?? '—') },
    { label: 'Modelo', value: models || '—', mono: true },
    { label: 'Onde', value: operations || '—', mono: true },
  ]

  return (
    <EmailLayout
      variant="internal"
      preview={title}
      eyebrow="ALERTA INTERNO · MONITORAMENTO DE IA"
      title={title}
      subtitle={
        recovered
          ? 'As chamadas de IA voltaram a responder normalmente. O WhatsApp e o assistente já estão operando.'
          : 'As chamadas de IA estão falhando. Quem escreve no WhatsApp recebe aviso honesto e nada é gravado sem leitura da IA.'
      }
      cta={adminUrl ? { label: 'Abrir medição de IA', href: adminUrl } : undefined}
      footerNote="Um aviso quando a IA cai, um lembrete a cada 2 horas se continuar fora e um aviso quando volta."
    >
      {isProbe ? (
        <EmailCallout tone="info" title="Teste de alerta">
          Este é um teste do alerta. Nenhum usuário foi afetado.
        </EmailCallout>
      ) : null}

      <EmailMetricTable rows={rows} tone={recovered ? 'success' : 'danger'} />

      {!recovered && action ? (
        <EmailCallout tone="warm" title="O que fazer">
          {action}
        </EmailCallout>
      ) : null}

      {lastError ? <EmailText muted>Último erro: {lastError}</EmailText> : null}
    </EmailLayout>
  )
}

export const template = {
  component: AiGatewayAlertEmail,
  subject: (data: Record<string, any>) =>
    `[Axia] ${data?.isProbe ? '[Teste] ' : ''}${heading(data?.kind)}${data?.reason ? ` — ${data.reason}` : ''}`,
  displayName: 'Alerta: IA fora do ar',
  previewData: {
    kind: 'down',
    reason: 'Gateway ou Google instável (HTTP 503)',
    action: 'Instabilidade do provedor; acompanhar até normalizar.',
    lastError: 'http_503: upstream unavailable',
    openedAt: '19/11/2026 07:12',
    failureCount: 4,
    affectedOrgs: 3,
    models: 'google/gemini-3-flash-preview',
    operations: 'turn_resolve_text, turn_resolve_audio',
    adminUrl: 'https://app-axia.com.br/admin/observabilidade?tab=ia',
  },
} satisfies TemplateEntry
