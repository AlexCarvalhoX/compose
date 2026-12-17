/**
 * Régua de nutrição de lead não-cliente (phone_not_found).
 *
 * Contexto (auditoria 31/07/2026, telefone 5511948890025 — robô Porto Seguro):
 * a Axia mandou a MESMA copy de boas-vindas 6x (4 delas em 6 segundos), e no
 * turno seguinte simplesmente calou (`[silenced_mute_threshold_reached]`) sem
 * nenhuma despedida. Lead nunca soube o que fazer; conversa morreu no vazio.
 *
 * Esta função é a decisão única e determinística de "o que fazer neste turno":
 *
 *   Toque 1 → welcome   (boas-vindas com oferta)
 *   Toque 2 → nudge     ("ainda não te vi por lá, vou te dar um tempinho")
 *   Toque 3 → farewell  ("quando criar a conta é só me chamar")
 *   Toque 4+ → light    (resposta curta e factual com o link — NUNCA silêncio)
 *
 * 29/09/2026 (auditoria Nilton): pessoa que escreve NUNCA fica sem resposta.
 * Não existe mais mute por tempo. A única exceção é robô CONFIRMADO (resposta
 * automática de outra empresa): recebe uma resposta por janela (`bot_hold`
 * depois do 1º toque), porque responder a cada mensagem cria laço robô↔robô.
 *
 * Reset de sessão: gap > 24h desde o último contato zera o passo.
 *
 * PURA: sem I/O, sem Date.now() implícito (recebe `now`). Toda a persistência
 * é responsabilidade do caller.
 */

export type LeadTouchAction = 'welcome' | 'nudge' | 'farewell' | 'light' | 'bot_hold'

export interface ResolveLeadTouchInput {
  /** `last_contacted_at` do lead (ISO) — null se primeiro contato absoluto. */
  lastContactedAt?: string | null
  /** `nurture_step` persistido (0 = nenhum toque nesta sessão). */
  nurtureStep?: number | null
  /** Telefone marcado como robô/IVR. */
  isLikelyBot?: boolean
  /** Instante atual em ms. */
  now: number
}

export interface ResolveLeadTouchResult {
  /** Toque desta sessão (1..4+). */
  touch: number
  action: LeadTouchAction
  /** true quando o gap > SESSION_GAP_MS reiniciou a régua. */
  resetSession: boolean
  /** Passo a persistir em `whatsapp_leads.nurture_step`. */
  nextStep: number
}

/** Gap que reinicia a régua: 24h sem contato = sessão nova. */
export const SESSION_GAP_MS = 24 * 60 * 60 * 1000

/** Frase neutra fixa para robô confirmado (no máximo 1x/24h por número). */
export const BOT_HOLD_NEUTRAL_REPLY =
  'Recebi sua mensagem. Sou a Axia, assistente financeira. Se quiser falar com a gente, escreva o que precisa.'

export function resolveLeadTouch(input: ResolveLeadTouchInput): ResolveLeadTouchResult {
  const isBot = input.isLikelyBot === true
  const prevStep = Math.max(0, Number(input.nurtureStep || 0))

  const lastMs = input.lastContactedAt ? new Date(input.lastContactedAt).getTime() : NaN
  const gap = Number.isFinite(lastMs) ? input.now - lastMs : Infinity
  const resetSession = gap >= SESSION_GAP_MS

  const touch = resetSession ? 1 : prevStep + 1

  if (isBot) {
    if (touch <= 1) return { touch: 1, action: 'welcome', resetSession, nextStep: 1 }
    return { touch, action: 'bot_hold', resetSession, nextStep: touch }
  }

  if (touch <= 1) return { touch: 1, action: 'welcome', resetSession, nextStep: 1 }
  if (touch === 2) return { touch: 2, action: 'nudge', resetSession, nextStep: 2 }
  if (touch === 3) return { touch: 3, action: 'farewell', resetSession, nextStep: 3 }
  return { touch, action: 'light', resetSession, nextStep: touch }
}

// ─────────────────────────────────────────────────────────────────────────────
// Intenção do lead (04/08/2026)
//
// O trilho `phone_not_found` respondia a MESMA escada de 3 textos comerciais
// independente do que a pessoa dizia. "Como vinculo meu whats com o app?" e
// "Mas já fiz meu cadastro" recebiam oferta de trial — a Axia soava um robô.
//
// Esta função NÃO substitui a IA: ela decide (a) o texto de fallback correto
// quando a IA não pode rodar (teto de custo / robô / falha) e (b) a pista de
// contexto injetada no prompt. A redação natural continua sendo da IA.
// PURA e determinística — sem I/O.
// ─────────────────────────────────────────────────────────────────────────────

export type LeadMessageIntent = 'how_to_link' | 'already_registered' | 'general'

const LINK_SIGNALS = [
  'vincul', 'vincular', 'conectar', 'conecto', 'ligar meu whats', 'ligo meu whats',
  'cadastrar esse numero', 'cadastrar este numero', 'colocar meu numero',
]
const ALREADY_SIGNALS = [
  'ja fiz meu cadastro', 'ja fiz cadastro', 'ja tenho conta', 'ja sou cliente',
  'ja me cadastrei', 'ja assinei', 'ja pago', 'sou assinante', 'ja tenho cadastro',
]

function foldForLeadIntent(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function resolveLeadIntent(rawText?: string | null): LeadMessageIntent {
  const text = foldForLeadIntent(rawText || '')
  if (!text) return 'general'

  // "já tenho conta" ganha de "vincular": quem afirma ser cliente precisa
  // primeiro ser reconhecido; o caminho de vinculação vem dentro da resposta.
  if (ALREADY_SIGNALS.some((s) => text.includes(s))) return 'already_registered'
  if (LINK_SIGNALS.some((s) => text.includes(s))) return 'how_to_link'
  return 'general'
}

/** Teto de chamadas de IA no trilho de lead por telefone a cada 24h. */
export const LEAD_AI_DAILY_CAP = 3
