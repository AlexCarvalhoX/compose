/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import {
  EmailCallout,
  EmailLayout,
  EmailMetricTable,
} from '../email-brand/index.ts'

interface Props {
  instance?: string
  state?: string
  severity?: string
  title?: string
  body?: string
  since?: string
  occurredAt?: string
  adminUrl?: string
}

const STATE_LABELS: Record<string, string> = {
  qr: 'Pedindo QR Code',
  logout: 'Desconectada',
  close: 'Fora do ar',
  connecting: 'Tentando reconectar',
  open: 'Conectada',
  unknown: 'Desconhecido',
}

const WhatsappInstanceAlertEmail = ({
  instance,
  state,
  title,
  body,
  since,
  occurredAt,
  adminUrl,
}: Props) => {
  const rows = [
    { label: 'Instância', value: instance || '—', mono: true },
    { label: 'Estado', value: STATE_LABELS[state || ''] || state || '—', bold: true },
    { label: 'Nesse estado desde', value: since || '—' },
    { label: 'Detectado em', value: occurredAt || '—' },
  ]

  return (
    <EmailLayout
      variant="internal"
      preview={title || 'WhatsApp fora do ar'}
      eyebrow="ALERTA INTERNO · CONEXÃO WHATSAPP"
      title={`🚨 ${title || 'WhatsApp fora do ar'}`}
      subtitle={body || 'A instância do WhatsApp parou de responder.'}
      cta={adminUrl ? { label: 'Abrir saúde da conexão', href: adminUrl } : undefined}
      footerNote="Alerta enviado no máximo uma vez a cada 30 minutos por instância. Quando reconectar, o painel registra sem novo e-mail."
    >
      <EmailMetricTable rows={rows} tone="danger" />

      <EmailCallout tone="success" title="Experiência no app preservada">
        Os usuários veem apenas um aviso leve dizendo que o WhatsApp está instável e podem lançar pelo aplicativo normalmente.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: WhatsappInstanceAlertEmail,
  subject: (data: Record<string, any>) =>
    `[Axia] 🚨 WhatsApp ${STATE_LABELS[data?.state || ''] || 'com problema'} — ${data?.instance || 'instância'}`,
  displayName: 'Alerta: Conexão do WhatsApp',
  previewData: {
    instance: 'axia-main',
    state: 'qr',
    severity: 'critical',
    title: 'WhatsApp pedindo QR Code (axia-main)',
    body: 'A sessão caiu de vez: a Evolution está gerando novo QR Code.',
    since: '07/08/2026 09:15',
    occurredAt: '07/08/2026 09:15',
    adminUrl: 'https://app-axia.com.br/admin/whatsapp?tab=conexao',
  },
} satisfies TemplateEntry
