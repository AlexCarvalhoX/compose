/**
 * PR-D — Template centralizado pra mídia não suportada (vídeo, documento, etc.).
 *
 * Antes: `📎 Ainda não leio documentos. Me envia como foto ou descreve por texto.`
 * Problema: frio, não lista o que SABEMOS fazer com mídia, e mente quando o
 * usuário manda um PDF (a feature de boleto/fatura PDF existe na web — PR-A
 * vai plugar no zap).
 *
 * Esta função devolve uma resposta acolhedora que ENSINA o que funciona já hoje
 * e prepara terreno pra quando PR-A entregar PDF.
 */

export interface UnsupportedMediaArgs {
  /** Português user-friendly do tipo recebido. Ex.: "vídeo", "documento", "figurinha". */
  kind: string
  /** Quando PR-A entregar PDF, passa true pra remover o item da lista. */
  pdfIngestEnabled?: boolean
  /** Subtipo do unsupported. 'document_pdf' altera a copy pra ser honesta sobre PDF. */
  subkind?: string
}

export function renderUnsupportedMediaReply(args: UnsupportedMediaArgs): string {
  const { kind, pdfIngestEnabled = false, subkind } = args

  // PDF tem copy própria: reconhece o arquivo, é honesto sobre o que falta,
  // e dá um caminho rápido. Sem mentir ("ainda não leio documentos").
  if (subkind === 'document_pdf' && !pdfIngestEnabled) {
    return [
      '📄 Recebi seu PDF aqui.',
      '',
      'Por enquanto eu leio melhor *foto* da página do boleto/fatura ou um *texto* curto com valor e vencimento — assim eu registro na hora.',
      '',
      'Ex.: "boleto Itaú 4.449,01 vence 22/06" 🧡',
    ].join('\n')
  }

  const opening = kind === 'vídeo'
    ? '🎬 Vídeo eu ainda não consigo ler.'
    : kind === 'documento'
      ? '📎 Esse formato de arquivo eu ainda não leio por aqui.'
      : '📎 Esse formato eu ainda não leio por aqui.'

  const lines: string[] = [
    opening,
    '',
    '*O que rola já hoje:*',
    '📸 *Foto* de boleto, fatura ou cupom',
    '🎤 *Áudio* descrevendo o gasto',
  ]
  if (pdfIngestEnabled) {
    lines.push('📄 *PDF* de boleto ou fatura')
  }
  lines.push('✍️ *Texto*: ex. "uber 32 reais ontem"')
  lines.push('')
  lines.push('Me manda de um desses jeitos que eu registro pra você. 🧡')
  return lines.join('\n')
}
