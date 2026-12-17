/**
 * batchDedupCheck — Fix 43.12 Bloco 2.
 *
 * Antes desta fix, o pipeline V2 batch (`commitReviewBatchDraft`) inseria
 * todos os itens sem checar duplicidade por item. Resultado: usuário reenvia
 * o mesmo áudio com 4 itens 10min depois (hash diferente porque transcrição
 * variou), e o sistema gravava 8 lançamentos.
 *
 * Este helper roda um `checkRecentDuplicate`-equivalente *por item* antes
 * de inserir. Itens duplicados são pulados e devolvidos pra o caller
 * incluir num menu 1️⃣/2️⃣ ("registrar mesmo assim / não, era duplicidade").
 *
 * Janela: 24h (mídia) — paridade com `checkRecentDuplicate(isMediaMessage=true)`
 * em index.ts. Match: valor ±5% AND categoria ou descrição similar.
 *
 * @see mem://features/whatsapp-fix42-category-integrity (cenário D)
 * @see docs/whatsapp-system-map.md changelog v16
 */

const TWENTY_FOUR_H_MS = 24 * 60 * 60 * 1000

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

export interface BatchDedupItem {
  /** Identificador interno do item (ex.: index ou item_id do draft). */
  ref: string
  type: 'income' | 'expense'
  amount: number
  category?: string | null
  description?: string | null
}

export interface BatchDedupHit {
  ref: string
  existing_id: string
  existing_descricao: string | null
  existing_valor: number
  existing_categoria: string | null
  ago_min: number
}

export interface BatchDedupResult {
  /** Itens que NÃO são duplicatas — seguem fluxo normal de insert. */
  fresh_refs: Set<string>
  /** Itens detectados como duplicata recente. */
  duplicates: BatchDedupHit[]
}

/**
 * Roda dedup por item contra contas_pagar/contas_receber recentes (24h).
 * Tolerante a falha — se a query der erro, devolve todos como fresh
 * (fail-open: melhor um falso negativo que travar todo o lote).
 */
export async function checkBatchDuplicates(
  supabase: any,
  orgId: string,
  items: BatchDedupItem[],
): Promise<BatchDedupResult> {
  const fresh_refs = new Set<string>(items.map((i) => i.ref))
  const duplicates: BatchDedupHit[] = []
  if (!items.length) return { fresh_refs, duplicates }

  // Pra economizar queries: pega TUDO de contas_pagar+contas_receber das últimas
  // 24h pra essa org de uma vez, depois compara em memória.
  const since = new Date(Date.now() - TWENTY_FOUR_H_MS).toISOString()
  const minAmount = Math.min(...items.map((i) => i.amount * 0.95))
  const maxAmount = Math.max(...items.map((i) => i.amount * 1.05))

  const [recCp, recCr] = await Promise.all([
    supabase
      .from('contas_pagar')
      .select('id, valor, descricao, categoria, created_at')
      .eq('organization_id', orgId)
      .gte('created_at', since)
      .gte('valor', minAmount)
      .lte('valor', maxAmount)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('contas_receber')
      .select('id, valor, descricao, categoria, created_at')
      .eq('organization_id', orgId)
      .gte('created_at', since)
      .gte('valor', minAmount)
      .lte('valor', maxAmount)
      .order('created_at', { ascending: false })
      .limit(200),
  ])

  if (recCp.error || recCr.error) {
    console.warn('[batchDedupCheck] query_failed_fail_open', {
      cp_error: recCp.error?.message,
      cr_error: recCr.error?.message,
    })
    return { fresh_refs, duplicates }
  }

  const recentExpenses = (recCp.data || []) as any[]
  const recentIncomes = (recCr.data || []) as any[]

  for (const item of items) {
    const pool = item.type === 'income' ? recentIncomes : recentExpenses
    const lo = item.amount * 0.95
    const hi = item.amount * 1.05
    const itemDesc = stripAccents((item.description || '').toLowerCase().trim())
    const itemCat = stripAccents((item.category || '').toLowerCase().trim())

    const hit = pool.find((row: any) => {
      const v = Number(row.valor || 0)
      if (v < lo || v > hi) return false
      const rDesc = stripAccents((row.descricao || '').toLowerCase().trim())
      const rCat = stripAccents((row.categoria || '').toLowerCase().trim())

      // Match forte: descrição igual (substring de qualquer lado).
      if (itemDesc && rDesc) {
        if (rDesc === itemDesc || rDesc.includes(itemDesc) || itemDesc.includes(rDesc)) {
          return true
        }
      }
      // Match fraco: categoria igual + valor exato (±0,01) — pega "café 5,50" repetido.
      if (itemCat && rCat && itemCat === rCat) {
        if (Math.abs(v - item.amount) < 0.02) return true
      }
      return false
    })

    if (hit) {
      const ago_min = Math.round((Date.now() - new Date(hit.created_at).getTime()) / 60_000)
      duplicates.push({
        ref: item.ref,
        existing_id: hit.id,
        existing_descricao: hit.descricao,
        existing_valor: Number(hit.valor),
        existing_categoria: hit.categoria,
        ago_min,
      })
      fresh_refs.delete(item.ref)
    }
  }

  if (duplicates.length > 0) {
    console.info('[dedup_detected]', JSON.stringify({
      kind: 'batch_item',
      total_items: items.length,
      duplicates_count: duplicates.length,
      duplicates: duplicates.map((d) => ({ ref: d.ref, ago_min: d.ago_min })),
    }))
  }

  return { fresh_refs, duplicates }
}

/**
 * Formata o bloco "⚠️ N já existiam" pra anexar no recibo do batch.
 * Devolve string vazia se nenhum dup — caller pode concatenar sem checar.
 */
export function formatBatchDedupSection(duplicates: BatchDedupHit[]): string {
  if (!duplicates.length) return ''
  const lines = duplicates.map((d) => {
    const valFmt = d.existing_valor.toFixed(2).replace('.', ',')
    const desc = d.existing_descricao || '—'
    const agoLbl = d.ago_min < 60 ? `${d.ago_min} min` : `${Math.round(d.ago_min / 60)}h`
    return `• ${desc} R$ ${valFmt} _(há ${agoLbl})_`
  })
  const plural = duplicates.length === 1 ? '1 já existia' : `${duplicates.length} já existiam`
  const header = `\n\n⚠️ *${plural}* (parecem repetição):`
  const footer =
    `\n\nSe quiser registrar ${duplicates.length === 1 ? 'esse mesmo assim' : 'esses mesmo assim'}, responde:`
    + `\n1️⃣ Registrar ${duplicates.length === 1 ? 'o pulado' : 'os pulados'}`
    + `\n2️⃣ Não, era duplicidade mesmo`
  return `${header}\n${lines.join('\n')}${footer}`
}
