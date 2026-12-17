/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import { EmailLayout, EmailText } from '../email-brand/index.ts'

const FeedbackResolvedEmail = ({ name }: { name?: string }) => (
  <EmailLayout
    preview="O problema que você nos avisou foi resolvido."
    eyebrow="AVISO RESOLVIDO"
    title={`Oi${name ? `, ${name}` : ''}! Resolvemos ✅`}
    subtitle="O problema que você nos avisou foi resolvido."
    footerNote="Obrigado por avisar, isso ajuda a Axia a melhorar. 🧡"
  >
    <EmailText>Pode voltar ao app e tentar de novo quando quiser.</EmailText>
  </EmailLayout>
)

export const template = {
  component: FeedbackResolvedEmail,
  subject: () => 'O problema que você nos avisou foi resolvido ✅',
  displayName: 'Aviso de problema resolvido',
  previewData: { name: 'Ana' },
}
