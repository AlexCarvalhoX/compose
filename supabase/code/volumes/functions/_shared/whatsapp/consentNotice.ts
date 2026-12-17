/**
 * Falas fixas do portão de consentimento de IA no WhatsApp.
 * Fonte única — o pipeline só importa daqui (Plano Mestre: copy fixa fora
 * do `unified-pipeline.ts`/`index.ts`).
 *
 * Regra: mensagem recebida antes do aceite é GUARDADA (`whatsapp_consent_holds`)
 * e lida em ordem após o aceite — por isso o texto promete isso.
 */

export const AI_CONSENT_LINK = 'https://app-axia.com.br/autorizar-ia'

function firstName(raw: string | null | undefined): string {
  const first = (raw || '').trim().split(/\s+/)[0] || ''
  if (!first) return ''
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

/** Primeiro aviso (no máximo 1x por dia enquanto houver mensagem guardada). */
export function aiConsentRequestNotice(name?: string | null): string {
  const n = firstName(name)
  return [
    n ? `Oi, ${n}! 👋` : 'Oi! 👋',
    '',
    'Recebi sua mensagem e a guardei sem analisá-la. 🧡',
    '',
    'Para eu conseguir *ler e anotar* o que você me manda, preciso da sua permissão para usar inteligência artificial.',
    '',
    '🔒 *Como funciona:*',
    '• Só o conteúdo das suas mensagens é analisado, para registrar seus lançamentos',
    '• Quem processa: Google (Gemini) e OpenAI',
    '• Seus dados *nunca* são usados para treinar IA',
    '',
    '👉 Autorize em 1 toque:',
    AI_CONSENT_LINK,
    '',
    'Se você autorizar, vou ler as mensagens guardadas na ordem e responder conforme forem processadas.',
  ].join('\n')
}

/** Mensagens seguintes enquanto aguarda (no máximo 1x a cada 6h). */
export function aiConsentHeldNotice(): string {
  return `Recebi e guardei esta mensagem sem analisá-la. 🧡 Quando você autorizar, vou processar as mensagens na ordem:\n${AI_CONSENT_LINK}`
}

/** Confirmação logo após o aceite, antes de ler as guardadas. */
export function aiConsentReleasedNotice(count: number): string {
  if (count <= 1) return 'Obrigada pela confiança! 🧡 Vou ler agora a mensagem que você me mandou.'
  return `Obrigada pela confiança! 🧡 Vou ler agora as ${count} mensagens que você me mandou, na ordem.`
}

/**
 * Quem escolheu usar sem IA (I.41): explica a escolha que a pessoa fez, o que
 * aconteceu com a mensagem dela e os dois caminhos. A mensagem fica guardada
 * sem leitura por 7 dias — autorizar nesse prazo faz ela ser lida.
 */
export function aiConsentDeclinedNotice(name?: string | null): string {
  const n = firstName(name)
  return [
    n ? `Oi, ${n}! 👋 Recebi sua mensagem.` : 'Oi! 👋 Recebi sua mensagem.',
    '',
    'Quando você criou sua conta, escolheu usar a Axia *sem inteligência artificial*. Por isso eu não li o que você mandou — sem essa permissão, não consigo entender texto, áudio ou foto por aqui.',
    '',
    'Você tem dois caminhos:',
    '',
    `1️⃣ *Quero usar pelo WhatsApp* — autorize em 1 toque e eu leio a mensagem que você acabou de mandar:\n${AI_CONSENT_LINK}`,
    '',
    '2️⃣ *Prefiro só o app* — tudo bem! Você lança direto em https://app-axia.com.br e eu sigo te mandando lembretes de contas por aqui.',
    '',
    'Seus dados ficam protegidos nos dois casos. 🧡',
  ].join('\n')
}

/** Mensagens seguintes de quem recusou (no máximo 1x a cada 6h). */
export function aiConsentDeclinedHeldNotice(): string {
  return `Guardei sua mensagem sem ler. Se quiser que eu anote pelo WhatsApp, autorize aqui: ${AI_CONSENT_LINK}`
}
