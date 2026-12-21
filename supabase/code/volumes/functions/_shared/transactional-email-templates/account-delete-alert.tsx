/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import type { TemplateEntry } from './registry.ts'
import { EmailLayout, EmailCallout } from '../email-brand/index.ts'

const AccountDeleteAlert = ({ adminUrl }: { adminUrl?: string }) => (
  <EmailLayout variant="internal" preview="Uma pessoa tentou excluir a conta e não conseguiu."
    eyebrow="ALERTA INTERNO · EXCLUSÃO DE CONTA" title="Exclusão de conta não concluiu"
    subtitle="Uma pessoa tentou sair da Axia e a exclusão falhou. A conta continua ativa."
    cta={adminUrl ? { label: 'Conferir no painel', href: adminUrl } : undefined}
    footerNote="Um aviso por pessoa. Tentativas repetidas não enviam novos e-mails.">
    <EmailCallout tone="warm" title="A saída precisa funcionar">
      Confira a falha no painel e corrija a exclusão. Não é necessário falar com a pessoa nem tentar retê-la para que ela consiga sair.
    </EmailCallout>
  </EmailLayout>
)

export const template = {
  component: AccountDeleteAlert,
  subject: '[Axia] Exclusão de conta não concluiu',
  displayName: 'Alerta interno: exclusão de conta',
  previewData: { adminUrl: 'https://app-axia.com.br/admin/observabilidade' },
} satisfies TemplateEntry
