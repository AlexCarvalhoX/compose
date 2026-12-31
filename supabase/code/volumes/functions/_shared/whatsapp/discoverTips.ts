// deno-lint-ignore-file no-explicit-any
/**
 * Move I.35 — descoberta no recibo. Cada recurso "escondido" fala UMA vez
 * na vida da pessoa, na primeira vez que faz sentido, e só pela vaga única
 * do rodapé (`createReceiptFooter`). Cadência durável via `claimNotice`.
 *
 * Nenhuma decisão semântica: as condições são FATO do que acabou de ser
 * gravado (data, tipo, quantidade, origem).
 */
import { claimNotice } from './noticeMemory.ts'
import { todayBRT } from '../dateUtils.ts'

export interface DiscoverItem {
  type: 'expense' | 'income' | string
  due_date?: string | null
  is_paid?: boolean
}

export type DiscoverKind = 'future_due' | 'batch' | 'monthly_report' | 'photo' | 'income'

const ONE_YEAR = 365 * 24 * 60 * 60

function dm(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`
}

function prevDay(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

/** Escolhe a dica candidata e seu texto — puro, testável. */
export function pickDiscoverTip(args: {
  items: DiscoverItem[]
  source: string
  textEntriesCount?: number
  monthEntriesCount?: number
  hasQueriedBefore?: boolean
  today?: string
}): { kind: DiscoverKind; text: string } | null {
  const today = args.today ?? todayBRT()
  const items = args.items ?? []
  const future = items
    .filter((i) => !i.is_paid && i.due_date && i.due_date.slice(0, 10) > today)
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))[0]
  if (future?.due_date) {
    const due = future.due_date.slice(0, 10)
    const eve = prevDay(due)
    const when = eve > today ? `dia ${dm(eve)} e no dia ${dm(due)}` : `no dia ${dm(due)}`
    return {
      kind: 'future_due',
      text: `💡 Ficou *a pagar* e eu te aviso ${when}. Depois de pagar, é só me dizer _paguei_ por aqui.`,
    }
  }
  if (items.length >= 3) {
    return { kind: 'batch', text: '💡 Quer o total do que falta pagar? Me pergunta _quanto tenho pra pagar esse mês?_' }
  }
  const dayOfMonth = Number(today.slice(8, 10)) || 0
  if (
    items.length > 0 &&
    args.hasQueriedBefore === false &&
    (dayOfMonth >= 25 || (args.monthEntriesCount ?? 0) >= 5)
  ) {
    return {
      kind: 'monthly_report',
      text: '💡 Fechando o mês? Você pode me perguntar _"quanto gastei esse mês?"_ ou _"me manda meu relatório detalhado do mês"_ — eu te passo o resumo na hora e o link seguro pra conferir tudo e baixar em PDF.',
    }
  }
  if (args.source === 'text' && (args.textEntriesCount ?? 0) >= 5) {
    return { kind: 'photo', text: '💡 Também leio foto de cupom e áudio. Manda do jeito que for mais fácil.' }
  }
  // Ensina receita a quem só lançou gasto. Antes a condição estava invertida:
  // a dica saía justamente no recibo de quem acabava de lançar uma receita.
  if (items.length > 0 && items.every((i) => i.type !== 'income')) {
    return { kind: 'income', text: '💡 Recebimento também conta: me manda _recebi 500 do cliente_ que eu anoto como receita.' }
  }
  return null
}

/** Candidato preguiçoso para o rodapé: só queima a trava se a vaga chegar. */
export function discoverTipCandidate(supabase: any, args: {
  organization_id: string | null | undefined
  phone: string | null | undefined
  items: DiscoverItem[]
  source: string
  textEntriesCount?: number
  monthEntriesCount?: number
  hasQueriedBefore?: boolean
  today?: string
}): () => Promise<string> {
  return async () => {
    if (!args.phone) return ''
    let hasQueriedBefore = args.hasQueriedBefore
    let monthEntriesCount = args.monthEntriesCount
    const today = args.today ?? todayBRT()
    const dayOfMonth = Number(today.slice(8, 10)) || 0

    // Só consulta o banco quando a vaga do rodapé chegou e não há dica de maior prioridade.
    const needsReportCheck = hasQueriedBefore === undefined && args.items.length > 0 && args.organization_id
    if (needsReportCheck && (dayOfMonth >= 25 || (monthEntriesCount ?? 0) >= 5)) {
      try {
        const { count, error } = await supabase
          .from('whatsapp_turn_artifacts')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', String(args.organization_id))
          .eq('extracted->plan->>action', 'consultar')
        // Fail-closed: em erro de leitura, não presume que a pessoa nunca consultou.
        hasQueriedBefore = error ? true : (count ?? 0) > 0
      } catch {
        hasQueriedBefore = true
      }
    }

    const tip = pickDiscoverTip({
      ...args,
      today,
      hasQueriedBefore,
      monthEntriesCount,
    })
    if (!tip) return ''
    const allowed = await claimNotice(supabase, {
      organization_id: String(args.organization_id ?? ''),
      phone: String(args.phone),
      key: `discover:${tip.kind}`,
      ttlSeconds: ONE_YEAR,
      maxLifetime: 1,
      scope: 'phone',
    })
    return allowed ? `\n\n${tip.text}` : ''
  }
}
