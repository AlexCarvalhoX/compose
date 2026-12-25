import { isNeutralTitle } from './neutralTitle.ts'

/**
 * Aviso de falha honesta — fonte ÚNICA do texto e da regra de dedup.
 *
 * Plano mestre, regra 5 ("falha é visível"): quando o turno não grava, o
 * usuário precisa saber DE NOVO a cada tentativa. O dedup de render existe
 * para não repetir RECIBO; aplicar a mesma janela ao aviso de falha esconde
 * o fato e devolve uma resposta social no lugar dele — foi o que aconteceu em
 * 26/08/2026 ("Essa resposta eu já tinha te mandado…" depois de duas falhas
 * seguidas de gravação).
 */
export const HONEST_FAILURE_NOTICE =
  'Tive um problema pra processar essa mensagem agora e não gravei nada.\n\nPode me mandar de novo em instantes?'

/**
 * Edição que não mudou nenhum campo (01/11/2026, +55 84 92179-1652, traces
 * a38fd34d/a103f807/3f55cae1): "Só mandei as contas não paguei" chegava como
 * edição vazia e virava "Tive um problema" — falha falsa. Não é falha técnica:
 * é fato (nada mudou). Regra 4/5: conta o que aconteceu e onde se faz.
 * O código NÃO adivinha o pedido (Regra 3).
 */
export const EDIT_NOTHING_CHANGED_PREFIX = 'Não mudei nada'
export function editNothingChangedNotice(appUrl: string): string {
  return `${EDIT_NOTHING_CHANGED_PREFIX} nesses lançamentos. 🧡\n\nSe é para marcar como pago, voltar para pendente ou mudar a data, isso é feito no app:\n👉 https://${appUrl}`
}

/**
 * Move I.56 (07/12/2026): pedido de edição que JÁ estava gravado. É fato,
 * não falha: mostra o estado atual vindo do banco (e o total real da fatura,
 * quando houver). Nunca fala de baixa/data se o pedido não era isso.
 */
export const EDIT_ALREADY_APPLIED_PREFIX = '✅ Já está assim'
export function editAlreadyAppliedNotice(lines: string[], invoiceLines: string[] = []): string {
  const body = lines.filter(Boolean).join('\n')
  const extra = invoiceLines.filter(Boolean)
  return `${EDIT_ALREADY_APPLIED_PREFIX}, não precisei mudar nada:\n\n${body}${extra.length ? `\n\n${extra.join('\n')}` : ''}`
}

/** Move I.56: abatimento pedido sem prova nesta mensagem — nada gravado. */
export function cardCreditUnprovenNotice(): string {
  return 'Não alterei a fatura. 🧡\n\nSe é para abater um valor do cartão, me escreve nesta mensagem o que descontar, por exemplo: _"desconta os R$ 70 da fatura"_.'
}

/**
 * Alvo ausente ao cancelar/editar (Move I.52, 30/11/2026, trace 6a1ec2f2):
 * "Cancela" sem lançamento apontado caía em `mutation_targets_invalid` →
 * `HONEST_FAILURE_NOTICE` ("Tive um problema… manda de novo"). Não é falha
 * técnica: é fato honesto — nenhum lançamento recente correspondeu ao pedido.
 */
export const CANCEL_TARGET_NOT_FOUND_PREFIX = 'Não encontrei um lançamento recente'
export function cancelTargetNotFoundNotice(
  appUrl: string,
  action: 'cancelar' | 'editar' = 'cancelar',
): string {
  const verb = action === 'cancelar' ? 'cancelar' : 'alterar'
  const consequence = action === 'cancelar' ? 'Nada foi apagado.' : 'Nada foi alterado.'
  return `${CANCEL_TARGET_NOT_FOUND_PREFIX} para ${verb}. ${consequence} 🧡\n\nSe quiser mexer em um lançamento específico, responde citando o recibo dele ou confere direto no app:\n👉 https://${appUrl}`
}

/**
 * Prefixo estável do aviso de valor não confirmado (03/09/2026, trace
 * 757bc532). O item foi ouvido, mas o valor não se provou na fonte — a Axia
 * cita o que ouviu e pergunta, em vez de culpar o transporte.
 */
export const AMOUNT_UNANCHORED_PREFIX = 'Ouvi'

/** Fonte ÚNICA do texto de valor não confirmado. */
export const AMOUNT_UNANCHORED_TEXT_PREFIX = 'Entendi'

/**
 * Move I.54: pedido digitado sem valor ("Recebi o salário hoje") ganha a
 * variante de texto — "ouvi" soa errado para quem escreveu.
 */
export function amountUnanchoredNotice(
  reading: string,
  source: 'text' | 'audio' | 'image' | 'media' = 'audio',
): string {
  const leitura = (reading ?? '').trim().slice(0, 180)
  if (source === 'text') {
    return `${AMOUNT_UNANCHORED_TEXT_PREFIX} _"${leitura}"_, mas não vi o valor. 💬\n\nMe diz só o valor que eu registro agora.`
  }
  return `${AMOUNT_UNANCHORED_PREFIX} _"${leitura}"_, mas não consegui confirmar o valor. 💬\n\nMe diz só o valor que eu registro agora.`
}

/**
 * Textos que o transporte NUNCA pode engolir por serem iguais ao anterior.
 * Lista curta e explícita — dedup segue valendo para todo o resto.
 */
/**
 * Guarda antes do aceite de IA falhou (03/10/2026, Margarete): a mensagem
 * não foi lida nem guardada — a pessoa precisa saber, nunca silêncio.
 */
export const CONSENT_HOLD_FAILURE_NOTICE =
  'Recebi sua mensagem, mas não consegui guardar agora. 🙏\n\nPode mandar de novo em instantes? Ainda não analisei nada.'

/**
 * Áudio/imagem antes do aceite de IA não pôde ser guardado (I.40). Sai uma
 * vez por mensagem (dedup do transporte por messageId) — nunca silêncio.
 */
export const CONSENT_MEDIA_RETRY_NOTICE =
  'Recebi seu áudio ou imagem, mas não consegui guardar o arquivo com segurança. Pode mandar de novo? Ainda não analisei o conteúdo. 🧡'

/** Prefixo estável do aviso de valor repetido ambíguo (sem citação). */
export const SAME_AMOUNT_EDIT_PREFIX = 'Vi que você mandou'

export function sameAmountEditClarificationNotice(args: {
  rawText: string
  targetDescription: string
  targetAmount: number
  targetDirection: 'income' | 'expense'
}): string {
  const rawClean = (args.rawText ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const fmt = Number(args.targetAmount).toFixed(2).replace('.', ',')
  const isInc = args.targetDirection === 'income'
  const tipoAtual = isInc ? 'receita' : 'despesa'
  const rawDesc = (args.targetDescription ?? '').trim()
  const hasRealTitle = Boolean(rawDesc) && !isNeutralTitle(rawDesc)
  const targetRef = hasRealTitle
    ? `*${rawDesc}* (R$ ${fmt} · ${tipoAtual}) anotado recente`
    : `${isInc ? 'uma receita' : 'uma despesa'} de *R$ ${fmt}* anotada recente`
  const pron = hasRealTitle ? 'esse' : 'essa'
  return `${SAME_AMOUNT_EDIT_PREFIX} _"${rawClean}"_, e já tem ${targetRef}. 🧡\n\nÉ um lançamento *novo* ou quer *ajustar* ${pron} anterior?`
}

const NON_DEDUPABLE = [HONEST_FAILURE_NOTICE, CONSENT_HOLD_FAILURE_NOTICE]

/**
 * Resultado do turno para a reação da mensagem (I.67): quem recebeu um aviso
 * de falha não recebe ✅ — só some o ⏳. Fonte única: o próprio texto de
 * falha, que mora neste arquivo.
 */
export type TurnOutcome = 'done' | 'failed'
export function turnOutcomeFromReply(text: string | null | undefined): TurnOutcome {
  const t = (text ?? '').trim()
  if (!t) return 'done'
  return NON_DEDUPABLE.some((notice) => t === notice.trim()) || t === CONSENT_MEDIA_RETRY_NOTICE.trim()
    ? 'failed'
    : 'done'
}

export function isNonDedupableNotice(text: string): boolean {
  const t = (text ?? '').trim()
  if (NON_DEDUPABLE.some((notice) => t === notice.trim())) return true
  // Aviso de valor não confirmado: o reenvio do MESMO áudio produz texto
  // idêntico; engolir por dedup deixaria o usuário sem resposta justamente na
  // segunda tentativa.
  if (t.startsWith(`${AMOUNT_UNANCHORED_TEXT_PREFIX} _"`) && t.includes('não vi o valor')) return true
  if (t.startsWith(`${SAME_AMOUNT_EDIT_PREFIX} _"`) && t.includes('recente. 🧡')) return true
  return t.startsWith(`${AMOUNT_UNANCHORED_PREFIX} _"`)
    && t.includes('não consegui confirmar o valor')
}

/**
 * Cobertura incompleta — fonte ÚNICA do texto (03/09/2026, traces d9e6d732 e
 * cdfd7ab0). Antes, o pipeline imprimia o código do verificador
 * (`amount_not_in_reading:Energético`) dentro da fala da Axia.
 *
 * Aqui só entra FATO: o que a pessoa disse. Sem identificador, sem código,
 * sem nome de campo.
 */
export type CoverageGapFact = {
  kind: 'amount_not_in_reading' | 'line_not_quoted' | 'document_total_missing'
  description?: string
  quote?: string
}

export function coverageIncompleteNotice(gaps: CoverageGapFact[]): string | null {
  const named = gaps
    .map((g) => String(g.description ?? g.quote ?? '').trim())
    .filter((s) => s.length > 0 && s !== '?')
    .slice(0, 3)
  if (!gaps.length) return null
  if (!named.length) {
    return '⚠️ _Parte da sua mensagem eu não consegui confirmar e não virou lançamento. Se faltou algo, é só me mandar de novo._'
  }
  const lista = named.map((n) => `*${n}*`).join(', ')
  const plural = named.length > 1
  return plural
    ? `⚠️ _Não consegui confirmar o valor de ${lista}, então não registrei esses. Me diz os valores que eu lanço._`
    : `⚠️ _Não consegui confirmar o valor de ${lista}, então não registrei esse. Me diz o valor que eu lanço._`
}
