/**
 * Falas fixas do portão de consentimento de IA no WhatsApp.
 * Fonte única — o pipeline só importa daqui (Plano Mestre: copy fixa fora
 * do `unified-pipeline.ts`/`index.ts`).
 *
 * Regras (caso Rental, 14/12/2026):
 *  - abre pelo que a pessoa ganha, nunca pelo que a Axia não fez;
 *  - UM pedido só: responder *1* na própria conversa;
 *  - todo pedido diz QUEM processa (Google e OpenAI) e que nada vira treino —
 *    sem isso o "sim" não vale como permissão;
 *  - nunca promete autorizar "num toque" em link que exige login;
 *  - "Responda *1*" só para número CONFIRMADO: o banco recusa o aceite de
 *    número não confirmado, então quem pulou a confirmação ouve primeiro
 *    onde confirmar (`aiConsentUnverifiedPhoneNotice`), nunca um pedido
 *    que não vai valer (18/12/2026).
 * Mensagem recebida antes do aceite é GUARDADA (`whatsapp_consent_holds`)
 * e lida em ordem após o aceite — por isso o texto promete isso.
 */

/** Página pública (abre sem login) com os detalhes do uso de IA. */
export const AI_CONSENT_DETAILS_LINK = 'app-axia.com.br/privacidade'

/** Versões do texto lido antes do "sim" (prova em `ai_consent_audit`). */
export const CONSENT_NOTICE_VERSION = {
  request: 'wa_request_v2',
  closer: 'wa_closer_v1',
  welcome: 'wa_welcome_v1',
  unlock: 'wa_unlock_v1',
  unverified: 'wa_unverified_v1',
} as const

export type ConsentHeldKind = 'audio' | 'image' | 'text' | null | undefined

function firstName(raw: string | null | undefined): string {
  const first = (raw || '').trim().split(/\s+/)[0] || ''
  if (!first) return ''
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

function heldLine(kind: ConsentHeldKind): { arrived: string; verb: string; target: string } {
  if (kind === 'audio') return { arrived: '🎙️ Seu áudio chegou e está guardado comigo.', verb: 'ouvir e anotar', target: 'este áudio' }
  if (kind === 'image') return { arrived: '📷 Sua foto chegou e está guardada comigo.', verb: 'ler e anotar', target: 'esta foto' }
  return { arrived: '💬 Sua mensagem chegou e está guardada comigo.', verb: 'ler e anotar', target: 'esta mensagem' }
}

const DISCLOSURE = `🔒 Só leio o que você me manda, e nada vira treino de IA.\nDetalhes: ${AI_CONSENT_DETAILS_LINK}`

/** Primeiro pedido (no máximo 1x por dia enquanto houver mensagem guardada). */
export function aiConsentRequestNotice(name?: string | null, kind?: ConsentHeldKind): string {
  const n = firstName(name)
  const h = heldLine(kind)
  return [
    n ? `Oi, ${n}! 🧡` : 'Oi! 🧡',
    '',
    h.arrived,
    '',
    `Falta só o seu "sim" para eu ${h.verb}. É a permissão para eu usar inteligência artificial (Google e OpenAI), que é como transformo áudio, texto e foto em lançamento.`,
    '',
    `👉 Responda *1* e eu já anoto ${h.target}.`,
    '',
    DISCLOSURE,
  ].join('\n')
}

/** Mensagens seguintes enquanto aguarda (no máximo 1x a cada 6h). */
export function aiConsentHeldNotice(): string {
  return 'Guardei mais esta também. 🧡 Responda *1* e eu leio tudo na ordem.'
}

/**
 * Áudio antes do "sim": não dá para ouvir (ouvir É usar a IA). Uma linha,
 * pedindo o "sim" escrito — nunca o pedido longo de novo.
 */
export function aiConsentAudioHeldNotice(): string {
  return '🎙️ Ainda não consigo ouvir. Me mande só um *1* escrito e eu já escuto tudo. 🧡'
}

/** Confirmação logo após o aceite, antes de ler as guardadas. */
export function aiConsentReleasedNotice(count: number): string {
  if (count <= 1) return 'Obrigada pela confiança! 🧡 Já estou lendo o que você me mandou.'
  return `Obrigada pela confiança! 🧡 Já estou lendo as ${count} mensagens que você me mandou, na ordem.`
}

/** "Sim" dado na conversa sem nada guardado: agradece e convida ao primeiro registro. */
export function aiConsentGrantedNotice(name?: string | null, trialFloorApplied = false): string {
  const n = firstName(name)
  return [
    n ? `Pronto, ${n}! 🧡 Obrigada pela confiança.` : 'Pronto! 🧡 Obrigada pela confiança.',
    ...(trialFloorApplied ? ['', '🎁 Seu teste começa a contar agora: são 7 dias inteiros.'] : []),
    '',
    '🎙️ Me conte um gasto do seu jeito, por áudio, texto ou foto, e eu anoto.',
  ].join('\n')
}

/** "Não" dado na conversa: acolhe, diz o que continua valendo e como voltar. */
export function aiConsentDeclinedInChatNotice(): string {
  return [
    'Tudo bem, fica como você preferir. 🧡',
    '',
    'Por aqui eu sigo te mandando os lembretes das suas contas, e você anota direto no app.',
    '',
    'Se mudar de ideia, é só me responder *1*.',
  ].join('\n')
}

/**
 * Fecho de mensagem automática (resumo, lembrete) para quem ainda não decidiu:
 * troca o "é só me mandar" pelo pedido, com a informação que valida o "sim".
 */
export function aiConsentCloserLine(): string {
  return '🔒 Para eu anotar o que você me manda, falta só o seu "sim" para eu usar inteligência artificial (Google e OpenAI); nada vira treino. Responda *1*.'
}

/** Boas-vindas no WhatsApp para quem conectou o número e ainda não decidiu. */
export function aiConsentWelcomeNotice(name?: string | null): string {
  const n = firstName(name)
  return [
    n ? `Oi, ${n}! Eu sou a *Axia* 🧡` : 'Oi! Eu sou a *Axia* 🧡',
    '',
    'Você me conta um gasto por áudio, texto ou foto, e eu deixo anotado e organizado.',
    '',
    'Para isso falta só o seu "sim": é a permissão para eu usar inteligência artificial (Google e OpenAI), que é como entendo o que você me manda.',
    '',
    '👉 Responda *1* e me conte seu primeiro gasto, do seu jeito.',
    '',
    DISCLOSURE,
  ].join('\n')
}

/**
 * Aviso único a quem conectou o WhatsApp e ficou sem decidir (14/12/2026).
 * `held` cita a mensagem que está guardada, quando existe.
 */
export function aiConsentUnlockNotice(name?: string | null, held?: ConsentHeldKind): string {
  const n = firstName(name)
  const cta = held === 'audio'
    ? '👉 Responda *1* e eu já ouço o áudio que você me mandou.'
    : held === 'image'
      ? '👉 Responda *1* e eu já leio a foto que você me mandou.'
      : held === 'text'
        ? '👉 Responda *1* e eu já leio a mensagem que você me mandou.'
        : '👉 Responda *1* e me conte seu primeiro gasto, do seu jeito.'
  return [
    n ? `Oi, ${n}! 🧡` : 'Oi! 🧡',
    '',
    'Vi que você conectou o WhatsApp, mas ficou faltando um passo meu: pedir o seu "sim" para eu usar inteligência artificial (Google e OpenAI). É com ela que transformo áudio, texto e foto em lançamento.',
    '',
    '🎁 Seu teste só começa a contar quando você disser sim: são 7 dias inteiros a partir daí.',
    '',
    cta,
    '',
    DISCLOSURE,
  ].join('\n')
}

/**
 * Quem escolheu usar sem IA (I.41): explica a escolha que a pessoa fez, o que
 * aconteceu com a mensagem dela e os dois caminhos. A mensagem fica guardada
 * sem leitura por 7 dias — autorizar nesse prazo faz ela ser lida.
 */
export function aiConsentDeclinedNotice(name?: string | null): string {
  const n = firstName(name)
  return [
    n ? `Oi, ${n}! 🧡 Sua mensagem chegou e está guardada.` : 'Oi! 🧡 Sua mensagem chegou e está guardada.',
    '',
    'Quando você criou sua conta, escolheu usar a Axia *sem inteligência artificial*. Por isso ainda não li o que você mandou: é com ela (Google e OpenAI) que entendo texto, áudio e foto por aqui.',
    '',
    '1️⃣ *Quero usar pelo WhatsApp*: responda *1* e eu já leio o que você mandou.',
    '',
    '2️⃣ *Prefiro só o app*: tudo bem! Você anota em app-axia.com.br e eu sigo te mandando os lembretes das contas por aqui.',
    '',
    DISCLOSURE,
  ].join('\n')
}

/** Mensagens seguintes de quem recusou (no máximo 1x a cada 6h). */
export function aiConsentDeclinedHeldNotice(): string {
  return 'Guardei esta também, sem ler. 🧡 Se quiser que eu anote por aqui, responda *1*.'
}

/** Onde confirmar o número: aba visível para dono, membro e cônjuge. */
export const PHONE_CONFIRM_LINK = 'app-axia.com.br/configuracoes?tab=profile'

/**
 * Número salvo mas não confirmado: o "1" ainda não vale (o banco recusa).
 * Diz o que falta, onde resolver e o que vem depois — com a informação de
 * quem processa, para o "1" valer assim que o número for confirmado.
 */
export function aiConsentUnverifiedPhoneNotice(name?: string | null, kind?: ConsentHeldKind): string {
  const n = firstName(name)
  const h = heldLine(kind)
  return [
    n ? `Oi, ${n}! 🧡` : 'Oi! 🧡',
    '',
    h.arrived,
    '',
    'Antes de eu começar, falta confirmar que este número é seu. Leva um minuto, lá no app:',
    `👉 ${PHONE_CONFIRM_LINK}`,
    '',
    'Depois é só me responder *1* aqui. É o seu "sim" para eu usar inteligência artificial (Google e OpenAI), que é como transformo áudio, texto e foto em lançamento.',
    '',
    DISCLOSURE,
  ].join('\n')
}

/** Quem respondeu "1" com o número ainda sem confirmar: curto, sem repetir tudo. */
export function aiConsentUnverifiedReplyNotice(reply: 'grant' | 'decline' = 'grant'): string {
  // A fala segue o que a pessoa respondeu: quem disse "não" nunca ouve "Seu *1*".
  if (reply === 'decline') return `Recebi sua resposta! 🧡 Para ela valer, falta só confirmar seu número no app: ${PHONE_CONFIRM_LINK}\nDepois é só me responder de novo.`
  return `Seu *1* chegou! 🧡 Para ele valer, falta só confirmar seu número no app: ${PHONE_CONFIRM_LINK}\nDepois me mande *1* de novo.`
}

/** O "sim"/"não" chegou e a gravação falhou: honesto, com o próximo passo. */
export function aiConsentReplyRetryNotice(): string {
  return 'Recebi sua resposta, mas não consegui registrar agora. 🧡 Me mande de novo em instantes?'
}

/** Fecho de mensagem automática para número ainda não confirmado: sem "Responda *1*". */
export function aiConsentUnverifiedCloserLine(): string {
  return `🔒 Para eu anotar o que você me manda, falta confirmar seu número no app: ${PHONE_CONFIRM_LINK}`
}
