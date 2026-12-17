/**
 * Step 8.4 — Provocações contextuais da Axia.
 *
 * Quando a Axia faz uma provocação ("quanto a gente separa pro date dos sonhos?"),
 * a próxima resposta numérica do usuário ("2000 reais") tem que ser interpretada
 * NO CONTEXTO da provocação — como criação/aporte de meta, NÃO como gasto/receita.
 *
 * Fluxo:
 *   1. Render emite uma frase com hook ("quanto separa pro X?") OU usuário menciona
 *      keyword de gatilho ("vou viajar", "geladeira nova").
 *   2. Pipeline chama recordActiveProvocation(...) gravando topic+category na tabela
 *      whatsapp_conversation_state.active_provocation com TTL de 10min.
 *   3. No próximo turno, intent-prompt injeta <PROVOCACAO_ATIVA> no system prompt.
 *      A IA classifica a resposta como goal.create / goal.add_contribution.
 *   4. Após Execute resolver, clearActiveProvocation(...) limpa o estado.
 *
 * Sem regex, sem handler binário — a IA decide com o contexto certo.
 */

const TTL_MINUTES = 10

export type ProvocationKind = 'goal_creation_offer'

export interface ActiveProvocation {
  kind: ProvocationKind
  /** Tópico da meta sugerida (ex: "Date dos sonhos", "Geladeira nova", "Viagem"). */
  topic: string
  /** Categoria semântica sugerida (alinhada com GoalCategory do client). */
  suggested_category: 'savings' | 'debt' | 'investment' | 'purchase' | 'emergency' | 'travel' | 'education' | 'health' | 'other'
  /** ISO 8601. */
  triggered_at: string
  /** Quanto tempo (em minutos) a provocação fica viva. */
  expires_in_minutes: number
}

/** Mapa de keywords → sugestão de provocação. Match estrito case-insensitive. */
export interface ProvocationTrigger {
  keywords: RegExp
  topic: string
  category: ActiveProvocation['suggested_category']
}

export const PROVOCATION_TRIGGERS: ProvocationTrigger[] = [
  // Viagem / lazer
  { keywords: /\b(viajar|viagem|f[eé]rias|trip|passeio)\b/i, topic: 'Viagem', category: 'travel' },
  // Compras de bens duráveis
  { keywords: /\b(geladeira|fog[aã]o|m[oó]vel|sof[aá]|tv nova|televis[aã]o nova|carro novo|moto nova|notebook|celular novo)\b/i, topic: 'Compra planejada', category: 'purchase' },
  // Eventos da vida
  { keywords: /\b(casamento|noivado|lua de mel)\b/i, topic: 'Casamento', category: 'savings' },
  // Educação
  { keywords: /\b(formatura|faculdade|p[oó]s|mestrado|mba|curso caro|intercambio|interc[aâ]mbio)\b/i, topic: 'Educação', category: 'education' },
  // Reserva
  { keywords: /\b(reserva|emerg[eê]ncia|colch[aã]o financeiro|fundo de emerg[eê]ncia)\b/i, topic: 'Reserva de emergência', category: 'emergency' },
  // Investimento / longo prazo
  { keywords: /\b(aposentadoria|aposentar|previd[eê]ncia|investir mais|come[cç]ar a investir)\b/i, topic: 'Investimento', category: 'investment' },
  // Saúde / bem-estar caro
  { keywords: /\b(cirurgia|tratamento|implante|ortodontia|harmoniza[cç][aã]o)\b/i, topic: 'Saúde', category: 'health' },
  // Quitação de dívida
  { keywords: /\b(quitar (?:a |o )?(?:d[ií]vida|empr[eé]stimo|cart[aã]o)|pagar (?:o |a )?(?:rotativo|nubank inteiro|fatura toda))\b/i, topic: 'Quitação de dívida', category: 'debt' },
]

/**
 * Detecta se o texto do usuário menciona um tópico-gatilho de meta.
 * Usado pelo pipeline pra emitir uma provocação automaticamente quando detecta
 * que o usuário "está pensando em" algo, mesmo sem pedir nada.
 *
 * Retorna o tópico + categoria sugeridos, ou null se nada bate.
 */
export function detectProvocationTrigger(text: string | undefined | null): { topic: string; category: ActiveProvocation['suggested_category'] } | null {
  const t = (text ?? '').trim()
  if (!t) return null
  for (const trig of PROVOCATION_TRIGGERS) {
    if (trig.keywords.test(t)) {
      return { topic: trig.topic, category: trig.category }
    }
  }
  return null
}

/**
 * Grava uma provocação ativa no estado conversacional do WhatsApp.
 * A provocação é o "contrato implícito" de que o próximo turno do usuário
 * deve ser interpretado nesse contexto.
 *
 * Não falha o pipeline em erro — log + retorna false.
 */
export async function recordActiveProvocation(
  supabase: any,
  phone: string,
  organization_id: string,
  provocation: Omit<ActiveProvocation, 'triggered_at' | 'expires_in_minutes'>,
): Promise<boolean> {
  const payload: ActiveProvocation = {
    ...provocation,
    triggered_at: new Date().toISOString(),
    expires_in_minutes: TTL_MINUTES,
  }
  try {
    const { error } = await supabase
      .from('whatsapp_conversation_state')
      .upsert(
        {
          phone,
          organization_id,
          active_provocation: payload,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'phone' },
      )
    if (error) {
      console.warn('[provocations][record] failed:', error.message)
      return false
    }
    return true
  } catch (e) {
    console.warn('[provocations][record] threw:', (e as Error).message)
    return false
  }
}

/**
 * Lê a provocação ativa do estado, respeitando o TTL de 10min.
 * Se expirada, retorna null (e dispara clear em background pra limpar).
 */
export async function readActiveProvocation(
  supabase: any,
  phone: string,
): Promise<ActiveProvocation | null> {
  try {
    const { data, error } = await supabase
      .from('whatsapp_conversation_state')
      .select('active_provocation')
      .eq('phone', phone)
      .maybeSingle()
    if (error || !data?.active_provocation) return null
    const prov = data.active_provocation as ActiveProvocation
    const triggered = new Date(prov.triggered_at).getTime()
    const ttlMs = (prov.expires_in_minutes ?? TTL_MINUTES) * 60 * 1000
    if (Date.now() - triggered > ttlMs) {
      // Expirada — limpa em background, não bloqueia
      void clearActiveProvocation(supabase, phone)
      return null
    }
    return prov
  } catch (e) {
    console.warn('[provocations][read] threw:', (e as Error).message)
    return null
  }
}

/** Limpa a provocação ativa após resolver (criação de meta, aporte, ou expiração). */
export async function clearActiveProvocation(
  supabase: any,
  phone: string,
): Promise<void> {
  try {
    await supabase
      .from('whatsapp_conversation_state')
      .update({ active_provocation: null, updated_at: new Date().toISOString() })
      .eq('phone', phone)
  } catch (e) {
    console.warn('[provocations][clear] threw:', (e as Error).message)
  }
}
