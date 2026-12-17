// I.60 — Uma rajada, uma resposta.
//
// Caso Raissa (11/12/2026): 16 fotos seguidas geraram mais de 15 mensagens
// (um recibo de 8 itens por foto, "Analisando o comprovante", avisos de saldo e
// 6 "Não anotei"). Regra: enquanto houver mais fotos/áudios do MESMO telefone
// pendentes na fila, o turno grava normalmente mas NÃO envia o recibo. A
// primeira foto retida manda um aviso curto; a última manda UM resumo com os
// fatos gravados de verdade naquela rajada (e o que falhou).
// Sem cron/timer: o queue-worker, serial por telefone, informa `burst_more_pending`.

// Teto de segurança: uma rajada longa (26 fotos ≈ 17 min) não pode perder as
// primeiras fotos do resumo. Os turnos já resumidos saem pelo `burst_summarized`.
export const BURST_WINDOW_MS = 2 * 60 * 60_000

export function burstFirstNotice(count?: number | null): string {
  const n = Number(count) || 0
  if (n < 2) return '📸 Recebi suas fotos e já estou lendo. Assim que terminar, te respondo por aqui 🧡'
  return `📸 Recebi suas ${n} fotos e já estou lendo. Assim que terminar, te respondo por aqui 🧡`
}

/** Compatibilidade: chamadores antigos. */
export const BURST_FIRST_NOTICE = burstFirstNotice(null)

export interface BurstFacts {
  media: number          // fotos/áudios da rajada (inclui o último)
  failed: number         // turnos da rajada que não gravaram nada
  expenses: number       // despesas (valor > 0)
  incomes: number
  expenseTotal: number   // soma das despesas positivas
  incomeTotal: number
  credits?: number       // estornos/créditos (valor < 0)
  creditTotal?: number   // soma absoluta dos estornos
  topCategories?: Array<{ label: string; total: number }>
  endingCount?: number   // parcelas que terminam aqui (parcela_atual = total)
  endingTotal?: number
  invoiceMonth?: string | null
  unlinkedInvoice?: boolean
  /** Fotos que não gravaram: posição na rajada e a primeira loja lida (se houver). */
  failedDetails?: Array<{ position: number; firstStore?: string | null }>
}

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const prettyCat = (slug: string) => {
  const t = String(slug || '').replace(/[_-]+/g, ' ').trim()
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Outros'
}

export function renderBurstSummary(f: BurstFacts, name?: string | null): string {
  const first = name ? String(name).trim().split(/\s+/)[0] : ''
  const unit = f.media === 1 ? 'foto' : 'fotos'
  const credits = f.credits ?? 0
  const creditTotal = f.creditTotal ?? 0
  const saved = f.expenses + f.incomes + credits
  const lines: string[] = []
  if (saved === 0) {
    lines.push(`${first ? `${first}, li` : 'Li'} suas ${f.media} ${unit}, mas não consegui anotar nada delas. Pode mandar de novo? Se for print de tela, manda sem cortar as bordas.`)
    return lines.join('\n')
  }
  const monthLabel = f.invoiceMonth && /^\d{4}-\d{2}$/.test(f.invoiceMonth)
    ? MONTHS[Number(f.invoiceMonth.slice(5, 7)) - 1] : null
  const what = monthLabel ? ` da fatura de ${monthLabel}` : ''
  const net = f.expenseTotal - creditTotal
  const count = f.expenses + credits
  lines.push(`✅ *${monthLabel ? `Fatura de ${monthLabel} lida` : `Pronto${first ? `, ${first}` : ''}`}*`)
  lines.push(`${f.media} ${unit}${count > 0 ? ` · ${count} ${count === 1 ? 'compra' : 'compras'}` : ''}`)
  lines.push('')
  if (count > 0) lines.push(`💳 *${monthLabel ? 'Total da fatura' : 'Total'}:* ${brl(net)}`)
  if (credits > 0) lines.push(`↩️ Estornos descontados: ${brl(creditTotal)} (${credits})`)
  if (f.incomes) lines.push(`💰 ${f.incomes === 1 ? 'Receita' : 'Receitas'}: ${brl(f.incomeTotal)} (${f.incomes})`)
  const top = (f.topCategories ?? []).slice(0, 3)
  if (top.length >= 2) {
    lines.push('')
    lines.push('📊 *Onde mais pesou*')
    for (const c of top) lines.push(`• ${c.label} — ${brl(c.total)}`)
  }
  if ((f.endingCount ?? 0) > 0) {
    lines.push('')
    const n = f.endingCount!
    lines.push(`🎉 ${n} ${n === 1 ? 'parcela termina' : 'parcelas terminam'} nesta fatura`)
    lines.push(`   ${brl(f.endingTotal ?? 0)} a menos no próximo mês`)
  }
  if (f.failed > 0) {
    lines.push('')
    const det = (f.failedDetails ?? []).filter((d) => d.position > 0)
    if (det.length === f.failed && det.length <= 3) {
      const which = det.map((d) => `a ${d.position}ª${d.firstStore ? ` (a que começa em "${d.firstStore}")` : ''}`).join(', ')
      lines.push(`⚠️ Faltou ler ${f.failed === 1 ? 'uma foto' : `${f.failed} fotos`}: ${which}. Se quiser, manda só ${f.failed === 1 ? 'ela' : 'elas'} de novo.`)
    } else {
      lines.push(`⚠️ Faltou ler ${f.failed === 1 ? 'uma foto' : `${f.failed} fotos`}. Se quiser, manda só ${f.failed === 1 ? 'ela' : 'elas'} de novo.`)
    }
  }
  lines.push('')
  lines.push('💬 Para ver tudo por categoria, me pergunte "como ficou minha fatura".')
  if (f.unlinkedInvoice) lines.push('💳 Cadastre o cartão no app para juntar essas compras nele: app-axia.com.br/meus-cartoes')
  else lines.push('📱 Ou abra no app: app-axia.com.br/transacoes')
  return lines.join('\n')
}

/** Nada gravado, mas há pergunta ou resposta própria: só o aviso de quais fotos falharam. */
export function burstFailedOnlyNotice(f: BurstFacts): string {
  const det = (f.failedDetails ?? []).filter((d) => d.position > 0)
  const n = f.failed
  const alvo = n === 1 ? 'uma foto' : `${n} fotos`
  if (det.length === n && n <= 3) {
    const which = det.map((d) => `a ${d.position}ª${d.firstStore ? ` (a que começa em "${d.firstStore}")` : ''}`).join(', ')
    return `⚠️ Não consegui ler ${alvo}: ${which}. Se quiser, manda só ${n === 1 ? 'ela' : 'elas'} de novo.`
  }
  return `⚠️ Não consegui ler ${alvo}. Se quiser, manda só ${n === 1 ? 'ela' : 'elas'} de novo.`
}

/** Turnos retidos desta rajada (ainda não resumidos), mais antigos primeiro. */
export async function loadHeldBurstTurns(supabase: any, phone: string): Promise<Array<{ id: string; metadata: any; content?: string | null }>> {
  const since = new Date(Date.now() - BURST_WINDOW_MS).toISOString()
  const { data } = await supabase.from('whatsapp_conversations')
    .select('id, metadata, content, created_at')
    .eq('phone', phone).eq('role', 'assistant')
    .gte('created_at', since)
    .contains('metadata', { burst_held: true })
    .order('created_at', { ascending: true })
    .limit(200)
  return (data ?? []).filter((r: any) => !r.metadata?.burst_summarized)
}

export async function computeBurstFacts(supabase: any, entryRefs: string[], media: number, failed: number, orgId?: string | null): Promise<BurstFacts> {
  const ids = [...new Set(entryRefs.filter(Boolean))]
  const facts: BurstFacts = {
    media, failed, expenses: 0, incomes: 0, expenseTotal: 0, incomeTotal: 0,
    credits: 0, creditTotal: 0, topCategories: [], endingCount: 0, endingTotal: 0,
    invoiceMonth: null, unlinkedInvoice: false,
  }
  const byCat = new Map<string, number>()
  const months = new Map<string, number>()
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    const [{ data: pay }, { data: rec }] = await Promise.all([
      supabase.from('contas_pagar')
        .select('id, valor, categoria, parcela_atual, total_parcelas, billing_month, invoice_unlinked')
        .in('id', chunk),
      supabase.from('contas_receber').select('id, valor').in('id', chunk),
    ])
    for (const r of pay ?? []) {
      const v = Number(r.valor) || 0
      if (v < 0) { facts.credits!++; facts.creditTotal! += Math.abs(v); continue }
      facts.expenses++; facts.expenseTotal += v
      const cat = String(r.categoria || 'outros')
      byCat.set(cat, (byCat.get(cat) ?? 0) + v)
      const tot = Number(r.total_parcelas) || 0
      if (tot > 1 && Number(r.parcela_atual) === tot) { facts.endingCount!++; facts.endingTotal! += v }
      if (r.billing_month) months.set(r.billing_month, (months.get(r.billing_month) ?? 0) + 1)
      if (r.invoice_unlinked) facts.unlinkedInvoice = true
    }
    for (const r of rec ?? []) { facts.incomes++; facts.incomeTotal += Number(r.valor) || 0 }
  }
  const top = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
  // Nome humano do catálogo ("Alimentação"), nunca o código ("Alimentacao").
  const names = new Map<string, string>()
  try {
    const slugs = top.map(([slug]) => slug)
    if (slugs.length) {
      const { data: cats } = await supabase.from('categorias')
        .select('slug, nome, is_native, organization_id').in('slug', slugs)
      for (const c of cats ?? []) {
        const own = orgId && c.organization_id === orgId
        if (c?.nome && (own || (c.is_native && !names.has(c.slug)))) names.set(c.slug, String(c.nome))
      }
    }
  } catch { /* cai no rótulo derivado */ }
  facts.topCategories = top.map(([slug, total]) => ({ label: names.get(slug) ?? prettyCat(slug), total: Math.round(total * 100) / 100 }))
  // Mês só aparece quando a rajada inteira é de UMA fatura.
  facts.invoiceMonth = months.size === 1 ? [...months.keys()][0] : null
  return facts
}

export async function markBurstSummarized(supabase: any, rows: Array<{ id: string; metadata: any }>): Promise<void> {
  for (const r of rows) {
    await supabase.from('whatsapp_conversations')
      .update({ metadata: { ...(r.metadata ?? {}), burst_summarized: true } })
      .eq('id', r.id)
  }
}
