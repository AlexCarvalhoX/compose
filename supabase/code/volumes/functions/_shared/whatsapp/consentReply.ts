/**
 * Leitura da resposta ao pedido de permissão de IA, SEM IA.
 *
 * Antes do "sim" nenhum conteúdo pode ir ao modelo — então este é o único
 * ponto do WhatsApp em que a resposta é lida por conjunto fechado, e é
 * mínimo de propósito: só a mensagem INTEIRA sendo um aceite ou uma recusa
 * curtos. Qualquer outra coisa ("sim, gastei 30") continua guardada, sem
 * leitura. Áudio nunca é aceite: ouvir já seria usar a IA.
 *
 * Só vale quando existe pedido recente gravado (`hasRecentConsentAsk`) e o
 * número está confirmado (conferido no banco por
 * `record_ai_consent_from_whatsapp`).
 */

export type ConsentReply = 'grant' | 'decline' | null

const GRANT = new Set([
  '1', 'sim', 's', 'ss', 'sim sim', 'ok', 'okay', 'pode', 'pode sim', 'sim pode', 'autorizo', 'sim autorizo',
  'eu autorizo', 'autorizado', 'aceito', 'sim aceito', 'eu aceito', 'permito', 'claro', 'sim claro',
  'pode ler', 'pode ouvir', 'pode usar', 'quero', 'sim quero', 'yes', 'um',
])

const DECLINE = new Set([
  '2', 'nao', 'n', 'nao autorizo', 'nao quero', 'nao aceito', 'nao permito', 'prefiro so o app',
  'so o app', 'prefiro o app', 'no', 'dois',
])

export function normalizeConsentReply(text: string | null | undefined): string {
  return String(text ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseConsentReply(messageType: string | null | undefined, text: string | null | undefined): ConsentReply {
  if (messageType !== 'text') return null
  const t = normalizeConsentReply(text)
  if (!t || t.length > 24) return null
  if (GRANT.has(t)) return 'grant'
  if (DECLINE.has(t)) return 'decline'
  return null
}

const ASK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/**
 * Cadência da fala completa de quem recusou. NUNCA maior que a janela do
 * pedido: enquanto a fala curta disser "responda *1*", precisa existir pedido
 * válido gravado — senão o "1" cai no vazio (buraco do dia 15 ao 30).
 */
export const CONSENT_DECLINED_NOTICE_TTL_SECONDS = ASK_WINDOW_MS / 1000

/** Registra que o pedido (com a informação de quem processa) foi enviado. */
// deno-lint-ignore no-explicit-any
export async function markConsentAsked(supabase: any, userId: string, noticeVersion: string): Promise<void> {
  const { error } = await supabase.from('ai_consent_audit').insert({
    user_id: userId, decision: 'asked', source: 'whatsapp', notice_version: noticeVersion,
  })
  if (error) console.error('[consent_ask_mark_failed]', error)
}

/** Versão do pedido mais recente (14 dias) ou null quando ninguém pediu. */
// deno-lint-ignore no-explicit-any
export async function recentConsentAskVersion(supabase: any, userId: string): Promise<string | null> {
  const since = new Date(Date.now() - ASK_WINDOW_MS).toISOString()
  const { data, error } = await supabase.from('ai_consent_audit')
    .select('notice_version, created_at')
    .eq('user_id', userId).eq('decision', 'asked').gte('created_at', since)
    .order('created_at', { ascending: false }).limit(1)
  if (error) { console.error('[consent_ask_lookup_failed]', error); return null }
  return data?.[0] ? String(data[0].notice_version || 'unknown') : null
}
