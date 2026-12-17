/**
 * Detector de bot/IVR externo conversando com a Axia (B.4).
 *
 * Cenário real (24/06/2026): bot "Assistente Virtual da Porto Seguro" mandou
 * mensagens estruturadas tipo "Digite seu CPF ou CNPJ" pro número de uma instância
 * Axia. A Axia (path de phone_not_found) chamou Gemini sem cota, sem limite, e
 * ficou em loop por 9+ turnos — gastando IA, alucinando intents ("mudar endereço
 * pelo chat"), e copiando CTAs estruturados do bot externo por contaminação
 * semântica do prompt.
 *
 * Esse detector é a primeira camada de defesa: marca o telefone como likely_bot
 * pra que o gate (B.1) aplique silêncio agressivo (turno 2+ = mute imediato).
 *
 * PRINCÍPIOS:
 * - Conservador: precisa de assinatura forte OU 2+ assinaturas fracas no mesmo turno.
 *   Falso positivo aqui é grave (cala usuário humano legítimo).
 * - Stateless: opera só no texto da mensagem atual. Cadência (3 msgs em <10s)
 *   é tratada no gate, não aqui.
 * - Sem regex de tema financeiro (NLP-first é responsabilidade do pipeline normal).
 */

export interface BotDetectionResult {
  is_likely_bot: boolean
  /** Lista de regex IDs que matcharam — pra telemetria/auditoria. */
  signatures: string[]
  /** 'strong' = 1 assinatura inequívoca (Assistente Virtual de X).
   *  'multi'  = ≥2 assinaturas fracas no mesmo turno.
   *  'none'   = não detectado. */
  evidence: 'strong' | 'multi' | 'none'
}

interface Signature {
  id: string
  re: RegExp
  /** Strong = match único já dispara detecção. Weak = precisa de 2+. */
  strength: 'strong' | 'weak'
}

const SIGNATURES: Signature[] = [
  // Assinatura STRONG inequívoca: "Assistente Virtual de X" / "Atendente Virtual"
  // / "Bot da X". Em conversa humana real, ninguém escreve isso.
  { id: 'assistente_virtual', re: /\b(assistente|atendente)\s+(virtual|digital|automátic[oa])\b/i, strength: 'strong' },
  { id: 'bot_identifier', re: /\b(sou\s+(o\s+)?bot|chatbot\s+da)\b/i, strength: 'strong' },

  // Assinaturas WEAK (precisam de 2+ no mesmo turno):
  // "Digite seu CPF/CNPJ", "Informe seu CPF", "Para continuar acesse"
  { id: 'digite_cpf_cnpj', re: /\b(digite|informe|envie)\s+(seu|sua)\s+(cpf|cnpj|n[uú]mero\s+de\s+cpf|protocolo)\b/i, strength: 'weak' },
  { id: 'para_continuar_cta', re: /\bpara\s+(continuar|prosseguir|seguir|finalizar)\s*[,:]?\s*(digite|acesse|envie|clique|informe)\b/i, strength: 'weak' },
  { id: 'menu_options_numeric', re: /\b(digite|escolha|selecione)\s+(uma\s+das\s+op[cç][oõ]es|a\s+op[cç][aã]o|o\s+n[uú]mero)\b/i, strength: 'weak' },
  { id: 'falar_com_atendente', re: /\bfalar\s+com\s+(um\s+)?atendente\s+(humano|real)\b/i, strength: 'weak' },
  { id: 'protocolo_atendimento', re: /\b(protocolo|n[uú]mero)\s+de\s+(atendimento|protocolo)\s*:?\s*\d{4,}/i, strength: 'weak' },
  { id: 'pressione_tecla', re: /\bpressione\s+\d/i, strength: 'weak' },

  // ─── Assinaturas adicionadas 31/07/2026 (auditoria robô Porto Seguro) ──────
  // O IVR se identificou explicitamente com "Esta é uma mensagem automática" e
  // "não consigo te ajudar por aqui" e NADA disso batia nas regras acima —
  // resultado: bot=false por 8 turnos e loop de copy repetida.
  { id: 'mensagem_automatica', re: /\b(esta|essa)\s+é\s+uma\s+mensagem\s+autom[aá]tica\b/i, strength: 'strong' },
  { id: 'atendimento_automatico', re: /\b(atendimento|resposta)\s+autom[aá]tic[oa]\b/i, strength: 'strong' },
  { id: 'nao_consigo_ajudar_aqui', re: /\bn[aã]o\s+consigo\s+(te\s+)?(ajudar|atender)\s+(por\s+)?aqui\b/i, strength: 'strong' },
  { id: 'nao_responda_mensagem', re: /\bn[aã]o\s+responda\s+(a\s+)?(esta|essa)\s+mensagem\b/i, strength: 'strong' },
  { id: 'encerrar_atendimento', re: /\b(vou\s+precisar\s+)?encerrar\s+(a\s+conversa|o\s+atendimento)\b/i, strength: 'weak' },
  { id: 'canais_digitais', re: /\bnossos\s+canais\s+(digitais|de\s+atendimento)\b/i, strength: 'weak' },
  // 03/10/2026: saudação automática de empresa ("Logo retornaremos sua mensagem").
  { id: 'retornaremos_mensagem', re: /\b(logo|em\s+breve|assim\s+que\s+poss[ií]vel)\s+retornaremos\b|\bretornaremos\s+(sua|o\s+seu|seu)\s+(mensagem|contato)\b/i, strength: 'strong' },
  { id: 'como_podemos_ajudar', re: /\bcomo\s+podemos\s+(te\s+|lhe\s+)?ajudar\b/i, strength: 'weak' },
  { id: 'bem_vindo_empresa', re: /\bbem[\s-]+vindo\s*\(a\)/i, strength: 'weak' },
  { id: 'nao_entendi_robotico', re: /\b(ainda\s+)?n[aã]o\s+entendi\b.*\b(encerrar|tentar\s+novamente|op[cç][aã]o)\b/i, strength: 'weak' },
]

export function detectLikelyBot(text: string): BotDetectionResult {
  const t = (text || '').trim()
  if (!t || t.length < 8) return { is_likely_bot: false, signatures: [], evidence: 'none' }

  const hits: string[] = []
  let strongHit = false

  for (const sig of SIGNATURES) {
    if (sig.re.test(t)) {
      hits.push(sig.id)
      if (sig.strength === 'strong') strongHit = true
    }
  }

  if (strongHit) {
    return { is_likely_bot: true, signatures: hits, evidence: 'strong' }
  }
  if (hits.length >= 2) {
    return { is_likely_bot: true, signatures: hits, evidence: 'multi' }
  }
  return { is_likely_bot: false, signatures: hits, evidence: 'none' }
}

/**
 * Detecção por CADÊNCIA (31/07/2026). Robô/IVR dispara rajadas: no trace da
 * Porto Seguro vieram 4 mensagens em 2 segundos, sem nenhuma assinatura textual
 * nas duas primeiras. Humano não digita assim.
 *
 * Stateless: recebe os timestamps (ms) das mensagens recentes do telefone —
 * a leitura é responsabilidade do caller.
 *
 * Regra: 3+ mensagens dentro de uma janela de 20s.
 */
export const CADENCE_WINDOW_MS = 20_000
export const CADENCE_MIN_MESSAGES = 3

export function detectBotByCadence(timestampsMs: number[]): boolean {
  if (!Array.isArray(timestampsMs) || timestampsMs.length < CADENCE_MIN_MESSAGES) return false
  const sorted = [...timestampsMs].filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  if (sorted.length < CADENCE_MIN_MESSAGES) return false
  for (let i = CADENCE_MIN_MESSAGES - 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - (CADENCE_MIN_MESSAGES - 1)] <= CADENCE_WINDOW_MS) return true
  }
  return false
}



/**
 * Sanitiza texto de usuário antes de injetar em prompt Gemini.
 * Substitui CTAs estruturadas típicas de IVR por placeholder neutro pra evitar
 * contaminação semântica do modelo (que copia "Digite seu CPF" no recibo).
 *
 * Usado em freeChatRenderer.buildUserPrompt — atua mesmo quando o detector
 * acima ainda não bateu (mensagem isolada com 1 assinatura fraca).
 */
export function sanitizeIvrInput(text: string): { text: string; replaced: string[] } {
  if (!text) return { text, replaced: [] }
  let out = text
  const replaced: string[] = []
  for (const sig of SIGNATURES) {
    if (sig.re.test(out)) {
      replaced.push(sig.id)
      out = out.replace(sig.re, '[instrução automatizada de outro sistema]')
    }
  }
  return { text: out, replaced }
}
