/**
 * Helper para listar candidatos recentes de cancelamento/edição via WhatsApp.
 *
 * Por que existe: o `cancel_last` antigo pegava cegamente "o último contas_pagar
 * criado nas últimas 2h". Isso quebra quando o usuário fez 3 lançamentos
 * seguidos (audio + texto + foto) — qualquer "cancela" apagava o item errado.
 *
 * Aqui mesclamos contas_pagar + contas_receber criados pelo mesmo user/org
 * dentro da janela, ordenados por created_at desc, e devolvemos um `id`
 * RASTREÁVEL — nunca "achismo" sobre o que é o último.
 *
 * Quando há `whatsapp_conversation_state.last_entry_id` válido na janela
 * (TTL não expirado, status != cancelado), ele entra primeiro como o
 * "candidato preferido" — é o item explicitamente em foco da conversa.
 */

export interface RecentEntryCandidate {
  id: string
  table: 'contas_pagar' | 'contas_receber'
  type: 'expense' | 'income'
  descricao: string
  valor: number
  categoria: string | null
  subcategoria: string | null
  data_vencimento: string | null
  created_at: string
  status: string
  /** True quando esse candidato é o `last_entry_id` da conversa (foco explícito). */
  is_active_focus: boolean
}

export interface GetRecentEntryCandidatesArgs {
  supabase: any
  organization_id: string
  user_id?: string | null
  phone?: string | null
  /** Quantos candidatos devolver. Default 3. */
  limit?: number
  /** Janela em minutos. Default 120 (2h). */
  windowMinutes?: number
}

/**
 * Devolve até `limit` candidatos cancelaveis/editáveis ordenados por mais recente.
 *
 * Inclui apenas registros com status != 'cancelado' (não faz sentido cancelar
 * algo já cancelado).
 *
 * Quando o user_id está disponível, filtra pelo dono original do lançamento
 * (evita cancelar item de outro membro da org). Se não houver user_id, usa
 * só organization_id (fallback seguro).
 */
export async function getRecentEntryCandidates(
  args: GetRecentEntryCandidatesArgs,
): Promise<RecentEntryCandidate[]> {
  const limit = Math.max(1, Math.min(args.limit ?? 3, 10))
  const windowMs = (args.windowMinutes ?? 120) * 60 * 1000
  const cutoff = new Date(Date.now() - windowMs).toISOString()

  // 1. Busca o foco ativo da conversa (se houver phone)
  let activeFocusId: string | null = null
  let activeFocusTable: 'contas_pagar' | 'contas_receber' | null = null
  if (args.phone) {
    try {
      const { data: state } = await args.supabase
        .from('whatsapp_conversation_state')
        .select('last_entry_id, last_entry_table, expires_at')
        .eq('phone', args.phone)
        .maybeSingle()
      if (
        state?.last_entry_id &&
        state?.last_entry_table &&
        (state.last_entry_table === 'contas_pagar' || state.last_entry_table === 'contas_receber') &&
        (!state.expires_at || new Date(state.expires_at).getTime() > Date.now())
      ) {
        activeFocusId = state.last_entry_id
        activeFocusTable = state.last_entry_table
      }
    } catch (_e) {
      // Não fatal — apenas seguimos sem foco ativo.
    }
  }

  // 2. Busca paralela em ambas as tabelas
  const fields = 'id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status, user_id'
  const queryBase = (table: 'contas_pagar' | 'contas_receber') => {
    let q = args.supabase
      .from(table)
      .select(fields)
      .eq('organization_id', args.organization_id)
      .neq('status', 'cancelado')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(limit + 2) // margem pra dedupe/filter posterior
    if (args.user_id) {
      q = q.eq('user_id', args.user_id)
    }
    return q
  }

  const [pagarRes, receberRes] = await Promise.all([
    queryBase('contas_pagar'),
    queryBase('contas_receber'),
  ])

  const candidates: RecentEntryCandidate[] = []

  for (const row of (pagarRes.data ?? []) as any[]) {
    candidates.push({
      id: String(row.id),
      table: 'contas_pagar',
      type: 'expense',
      descricao: String(row.descricao ?? '(sem descrição)'),
      valor: Number(row.valor ?? 0),
      categoria: row.categoria ?? null,
      subcategoria: row.subcategoria ?? null,
      data_vencimento: row.data_vencimento ?? null,
      created_at: String(row.created_at),
      status: String(row.status ?? 'pendente'),
      is_active_focus: row.id === activeFocusId && activeFocusTable === 'contas_pagar',
    })
  }
  for (const row of (receberRes.data ?? []) as any[]) {
    candidates.push({
      id: String(row.id),
      table: 'contas_receber',
      type: 'income',
      descricao: String(row.descricao ?? '(sem descrição)'),
      valor: Number(row.valor ?? 0),
      categoria: row.categoria ?? null,
      subcategoria: row.subcategoria ?? null,
      data_vencimento: row.data_vencimento ?? null,
      created_at: String(row.created_at),
      status: String(row.status ?? 'pendente'),
      is_active_focus: row.id === activeFocusId && activeFocusTable === 'contas_receber',
    })
  }

  // 3. Ordena: foco ativo primeiro, depois por created_at desc
  candidates.sort((a, b) => {
    if (a.is_active_focus && !b.is_active_focus) return -1
    if (!a.is_active_focus && b.is_active_focus) return 1
    return b.created_at.localeCompare(a.created_at)
  })

  return candidates.slice(0, limit)
}

/**
 * Tenta filtrar candidatos por uma dica em linguagem natural do usuário.
 * Ex: "o do mercado" → matches descrição. "o de 50" → matches valor.
 *     "o do nubank" → matches descricao/categoria contendo "nubank".
 *     "o primeiro" / "o último" → posicional.
 *
 * Se o hint identifica EXATAMENTE 1 candidato, retorna [esse_candidato].
 * Se for ambíguo (>1) ou não casar (0), retorna a lista original (mantém disambig).
 */
export function filterCandidatesByHint(
  candidates: RecentEntryCandidate[],
  hint: string | null | undefined,
): RecentEntryCandidate[] {
  if (!hint || candidates.length <= 1) return candidates
  const h = hint.toLowerCase().trim()
  if (!h) return candidates

  // Posicional
  if (/\b(primeir|first|1[ºo°])\b/.test(h)) return [candidates[0]]
  if (/\b(segund|second|2[ºo°])\b/.test(h) && candidates.length >= 2) return [candidates[1]]
  if (/\b(terceir|third|3[ºo°])\b/.test(h) && candidates.length >= 3) return [candidates[2]]
  if (/\b(últim|last|recent)\b/.test(h)) return [candidates[0]]

  // Valor: "o de 50", "o de 87,50", "o de R$ 220"
  const valueMatch = h.match(/\b(?:de\s+)?r?\$?\s*(\d+(?:[.,]\d+)?)\b/)
  if (valueMatch) {
    const target = Number(valueMatch[1].replace(',', '.'))
    if (target > 0) {
      const byValue = candidates.filter((c) => Math.abs(c.valor - target) < 0.51)
      if (byValue.length === 1) return byValue
    }
  }

  // Texto livre — match em descrição, categoria, subcategoria
  const tokens = h
    .replace(/\b(o|a|os|as|do|da|de|esse|essa|aquele|aquela|um|uma)\b/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3)

  if (tokens.length === 0) return candidates

  const scored = candidates.map((c) => {
    const haystack = [c.descricao, c.categoria, c.subcategoria]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    const hits = tokens.filter((t) => haystack.includes(t)).length
    return { c, hits }
  })

  const matched = scored.filter((s) => s.hits > 0).sort((a, b) => b.hits - a.hits)
  if (matched.length === 0) return candidates
  // Se o melhor match tem mais hits que o segundo, usa só ele
  if (matched.length === 1 || matched[0].hits > matched[1].hits) {
    return [matched[0].c]
  }
  // Empate → devolve só os empatados (disambig menor)
  const top = matched[0].hits
  return matched.filter((s) => s.hits === top).map((s) => s.c)
}
