// deno-lint-ignore-file no-explicit-any
/**
 * Move A.1 — Cadência de aviso é fato durável, e a memória é uma só.
 *
 * Regra do projeto:
 *   • Cadência medida em HORAS ou DIAS é fato do usuário → mora no banco.
 *   • Dedup medido em SEGUNDOS é fato do transporte → pode morar em memória.
 *
 * Antes deste módulo havia três padrões para o mesmo fato: `Map` em memória
 * (morria no cold start), `profiles.wa_preference_hint_sent_at` (one-shot) e
 * `whatsapp_user_facts` (o único correto, usado pela dica de "sem detalhe").
 * Esta é a definição única, sobre a memória durável que já existia — sem
 * tabela nova, sem RPC nova.
 *
 * Falha de banco = NÃO avisa. Silêncio é melhor que repetir.
 */

export interface NoticeClaim {
  organization_id: string
  phone: string
  /** Chave estável do aviso, ex.: `wa_status_pref:expense`. */
  key: string
  /** Janela em segundos. Só reabre depois dela. */
  ttlSeconds: number
  /** Teto de entregas na vida (opcional). Atingido = nunca mais. */
  maxLifetime?: number
  /**
   * Move A.6 — de quem é a cadência.
   *
   *  • 'org'   (padrão): o fato pertence ao espaço (orçamento estourado,
   *             cartão perto do limite). Cada espaço avisa por si.
   *  • 'phone': o fato pertence à PESSOA ("é assim que seus lançamentos
   *             entram"). Quem tem espaço pessoal e espaço empresa recebia a
   *             mesma lição uma vez por espaço, porque a chave era só do
   *             espaço (04/09/2026, telefone 5551 8309-0180: a trava ficou no
   *             espaço de destino e o outro espaço continuava "virgem").
   *             Aqui a leitura soma todas as linhas do telefone com a mesma
   *             `fact_key`; a gravação continua na linha do espaço corrente,
   *             então o índice único atual segue valendo — sem migração.
   */
  scope?: 'org' | 'phone'
}

/**
 * Reserva o direito de falar. `true` só quando a janela expirou (e o teto de
 * vida não foi atingido); nesse caso o carimbo já foi gravado.
 */
export async function claimNotice(
  supabase: any,
  claim: NoticeClaim,
): Promise<boolean> {
  const { organization_id, phone, key, ttlSeconds, maxLifetime } = claim
  const scope = claim.scope ?? 'org'
  if (!supabase || !organization_id || !phone || !key) return false
  const factKey = `notice:${key}`
  try {
    // Escopo 'phone': a lição é da pessoa — lê TODAS as linhas do telefone com
    // essa chave, em qualquer espaço. Escopo 'org': só a linha do espaço.
    let query = supabase
      .from('whatsapp_user_facts')
      .select('last_seen_at, occurrences, organization_id')
      .eq('phone', phone)
      .eq('fact_key', factKey)
    if (scope === 'org') query = query.eq('organization_id', organization_id)

    const { data } = await query
    const rows = Array.isArray(data) ? data : (data ? [data] : [])

    const occurrences = rows.reduce(
      (sum: number, r: any) => sum + Number(r?.occurrences ?? 0),
      0,
    )
    if (maxLifetime && occurrences >= maxLifetime) return false

    const last = rows.reduce((max: number, r: any) => {
      const t = r?.last_seen_at ? Date.parse(String(r.last_seen_at)) : 0
      return t > max ? t : max
    }, 0)
    if (last > 0 && Date.now() - last < ttlSeconds * 1000) return false

    // A gravação é sempre na linha do espaço corrente: o contador daquela
    // linha avança 1, e o teto de vida do escopo 'phone' soma as linhas.
    const ownRow = rows.find((r: any) => r?.organization_id === organization_id)
    const ownOccurrences = Number(ownRow?.occurrences ?? 0)

    const nowIso = new Date().toISOString()
    const { error } = await supabase.from('whatsapp_user_facts').upsert({
      organization_id,
      phone,
      fact_key: factKey,
      fact_value: nowIso,
      dimension: 'behavior',
      source: 'whatsapp',
      confidence: 1,
      occurrences: ownOccurrences + 1,
      last_seen_at: nowIso,
    }, { onConflict: 'organization_id,phone,fact_key' })
    if (error) {
      console.warn('[notice_claim_failed]', JSON.stringify({ key, error: error.message }))
      return false
    }
    return true
  } catch (e) {
    console.warn('[notice_claim_failed]', JSON.stringify({ key, error: String((e as Error)?.message ?? e) }))
    return false
  }
}
