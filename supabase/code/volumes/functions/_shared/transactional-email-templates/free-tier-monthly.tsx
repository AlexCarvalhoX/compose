/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'

import type { TemplateEntry } from './registry.ts'
import { formatMinPriceCopy } from '../pricing.ts'
import {
  EMAIL_URLS,
  EmailFeatureList,
  EmailHeroStat,
  EmailLayout,
  EmailText,
  firstNameOf,
  formatInt,
} from '../email-brand/index.ts'

interface Props { firstName?: string; entries?: number }

// Sem dado financeiro: só o contador de lançamentos da própria pessoa.
const FreeTierMonthlyEmail = ({ firstName, entries }: Props) => {
  const name = firstNameOf(firstName)
  const hasEntries = typeof entries === 'number' && entries > 0

  return (
    <EmailLayout
      preview={
        hasEntries
          ? `Você registrou ${formatInt(entries)} lançamentos no mês passado. Veja como ganhar tempo com a Axia completa.`
          : 'Seu espaço na Axia segue organizado no plano Gratuito. Veja o que a IA faz por você.'
      }
      eyebrow="PLANO GRATUITO · RESUMO DO MÊS"
      title={name ? `${name}, seu mês fechou 🧡` : 'Seu mês fechou 🧡'}
      subtitle="Seus lançamentos seguem guardados e organizados no app."
      cta={{
        label: 'Conhecer a Axia completa',
        href: EMAIL_URLS.upgrade,
      }}
      footerNote="Se tiver qualquer dúvida, é só responder este e-mail. Estou por aqui. 🧡"
    >
      {hasEntries ? (
        <EmailHeroStat
          label="Atividade no mês passado"
          value={`${formatInt(entries)} ${entries === 1 ? 'lançamento' : 'lançamentos'}`}
          caption="Constância é o que transforma controle financeiro em resultado real."
          tone="brand"
        />
      ) : (
        <EmailText>
          Seu espaço continua pronto e esperando os lançamentos deste mês no aplicativo.
        </EmailText>
      )}

      <EmailText>
        No plano Pessoal (a partir de <strong>{formatMinPriceCopy()}</strong>), você economiza tempo toda semana:
      </EmailText>

      <EmailFeatureList
        items={[
          {
            icon: '🎙️',
            title: 'Anotação por WhatsApp',
            description: 'Mande texto, áudio ou foto de comprovante sem precisar abrir formulário.',
          },
          {
            icon: '📄',
            title: 'Importação de faturas com IA',
            description: 'Envie o PDF do cartão e eu classifico cada compra automaticamente.',
          },
          {
            icon: '💡',
            title: 'Leitura real do seu dinheiro',
            description: 'Acompanho seus sonhos e mostro, com calma, onde dá para ganhar folga.',
          },
        ]}
      />
    </EmailLayout>
  )
}

export const template = {
  component: FreeTierMonthlyEmail,
  subject: (data: Record<string, any>) => {
    const name = firstNameOf(data.firstName)
    return name ? `${name}, seu mês na Axia fechou 🧡` : 'Seu mês na Axia fechou 🧡'
  },
  displayName: 'Gratuito — resumo do mês',
  previewData: { firstName: 'Alex', entries: 38 },
} satisfies TemplateEntry
