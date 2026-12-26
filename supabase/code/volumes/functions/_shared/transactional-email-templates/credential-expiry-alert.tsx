/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import type { TemplateEntry } from './registry.ts'
import { EmailLayout, EmailCallout } from '../email-brand/index.ts'

const CredentialExpiryAlert = ({
  title,
  body,
  expiryDate,
  daysLeft,
  adminUrl,
}: {
  title?: string
  body?: string
  expiryDate?: string
  daysLeft?: number
  adminUrl?: string
}) => {
  const headline = title || 'Chave próxima do vencimento'
  const details =
    body ||
    'Uma chave ou certificado de produção está próximo do vencimento e precisa ser renovado.'
  const tone = typeof daysLeft === 'number' && daysLeft <= 7 ? 'warm' : 'info'

  return (
    <EmailLayout
      variant="internal"
      preview={details}
      eyebrow="ALERTA INTERNO · VENCIMENTO DE CHAVE"
      title={headline}
      subtitle={
        expiryDate
          ? `Data de validade registrada: ${expiryDate}.`
          : 'Renove antes do vencimento para evitar interrupção.'
      }
      cta={adminUrl ? { label: 'Abrir painel de publicação', href: adminUrl } : undefined}
      footerNote="Enviado automaticamente nos marcos de 30, 15, 7, 3, 1 e 0 dias antes do vencimento."
    >
      <EmailCallout tone={tone} title="O que fazer">
        {details} Depois de renovar, atualize o valor no Bitwarden, no Dokploy e a nova data no painel.
      </EmailCallout>
    </EmailLayout>
  )
}

export const template = {
  component: CredentialExpiryAlert,
  subject: (data: Record<string, any>) =>
    `[Axia] ${data?.title || 'Chave próxima do vencimento'}`,
  displayName: 'Alerta interno: vencimento de chave',
  previewData: {
    title: 'Chave vence em 30 dias',
    body: 'Chave JWT "Entrar com Apple" (6 meses) vence em 02/03/2027. Programe a renovação com calma.',
    expiryDate: '2027-03-02',
    daysLeft: 30,
    adminUrl: 'https://app-axia.com.br/admin/publicar-ios',
  },
} satisfies TemplateEntry
