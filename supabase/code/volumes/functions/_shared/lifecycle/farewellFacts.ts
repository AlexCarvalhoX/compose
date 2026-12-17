import { fetchAllRows } from '../fetchAllRows.ts'
// Fatos reais da jornada, colhidos no momento da despedida.
//
// Regra de ouro do PERSUASION_GUIDE: fato vazio → a frase some, NUNCA vira
// genérico. Por isso este helper devolve zero/'' quando não há o que dizer:
// o template omite a linha inteira em vez de inventar afeto.
//
// Mesmo recorte usado pelo reencontro (`lifecycle-scheduler`): lançamentos
// não cancelados das duas tabelas + categoria mais frequente.

export interface FarewellJourneyFacts {
  entries_count: number
  top_category: string
}

export async function collectFarewellJourneyFacts(
  supabase: any,
  organizationId: string | null | undefined,
): Promise<FarewellJourneyFacts> {
  const empty: FarewellJourneyFacts = { entries_count: 0, top_category: '' }
  if (!organizationId) return empty

  try {
    const select = 'categoria'
    const [pagar, receber] = await Promise.all([
      fetchAllRows(() => supabase.from('contas_pagar').select(select)
        .eq('organization_id', organizationId).neq('status', 'cancelado').order('id')),
      fetchAllRows(() => supabase.from('contas_receber').select(select)
        .eq('organization_id', organizationId).neq('status', 'cancelado').order('id')),
    ])

    const rows: any[] = [...(pagar?.data || []), ...(receber?.data || [])]
    if (!rows.length) return empty

    const catCount = new Map<string, number>()
    for (const r of rows) {
      const cat = String(r?.categoria ?? '').trim()
      if (cat) catCount.set(cat, (catCount.get(cat) || 0) + 1)
    }
    let topCategory = ''
    let topN = 0
    for (const [cat, n] of catCount) {
      if (n > topN) { topCategory = cat; topN = n }
    }

    return { entries_count: rows.length, top_category: topCategory }
  } catch (e) {
    // Fato indisponível é fato ausente: a despedida sai sem a linha, nunca com
    // uma frase de efeito no lugar.
    console.warn('[collectFarewellJourneyFacts] falhou', (e as Error).message)
    return empty
  }
}
