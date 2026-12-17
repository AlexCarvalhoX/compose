/**
 * Envelope factual do Assistente web.
 *
 * Regra do plano mestre (Parte I, item 5): o contexto chega como DADO
 * ESTRUTURADO, nunca como prosa mandando a IA simular regra de código.
 * Aqui não existe decisão semântica — só coleta de fato do tenant.
 */

import { todayBRT, currentMonthBRT } from '../_shared/dateUtils.ts'

export interface AssistantEnvelope {
  hoje: string
  mes_corrente: string
  organizacao: { id: string; nome: string | null; plano: string | null }
  usuario: { nome: string | null }
  catalogo: { categoria: string; subcategorias: string[] }[]
  cartoes: { nome: string; bandeira: string | null; final: string | null; fecha_dia: number | null; vence_dia: number | null }[]
  contrapartes: string[]
  series_em_aberto: { nome: string; direcao: 'pagar' | 'receber'; parcelas_restantes: number }[]
  lancamentos_recentes: { descricao: string; valor: number; direcao: 'pagar' | 'receber'; data: string | null; status: string | null }[]
  orcamentos_ativos: { categoria: string; limite: number }[]
  metas_ativas: { titulo: string; alvo: number; atual: number }[]
  resumo_mes: { despesas_pagas: number; receitas_recebidas: number; a_pagar: number; a_receber: number }
  capacidades_web: { pode: string[]; nao_pode: string[] }
}

const CAPACIDADES = {
  pode: [
    'consultar despesas, receitas, cartões, faturas, parcelamentos, orçamentos, metas e investimentos',
    'comparar períodos e explicar variações com os números reais',
    'apontar a tela do app onde a pessoa resolve cada coisa',
  ],
  nao_pode: [
    'criar, editar, pagar ou excluir lançamento (o Assistente é leitura)',
    'alterar plano, telefone, e-mail ou qualquer dado sensível de conta',
    'ler foto ou áudio (isso é o canal WhatsApp)',
  ],
}

function num(v: unknown): number {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** Coleta paralela e tolerante a falha: qualquer bloco vazio nunca derruba o turno. */
export async function buildAssistantEnvelope(
  supabase: any,
  orgId: string,
  userName: string | null,
): Promise<AssistantEnvelope> {
  const hoje = todayBRT()
  const mes = currentMonthBRT()
  const inicioMes = `${mes}-01`
  const fimMes = `${mes}-31`

  const safe = async <T>(p: Promise<{ data: T | null }>): Promise<T | null> => {
    try { return (await p).data ?? null } catch { return null }
  }

  const [org, cats, subs, cards, pagar, receber, budgets, goals] = await Promise.all([
    safe(supabase.from('organizations').select('name, plan_status').eq('id', orgId).maybeSingle()),
    safe(supabase.rpc('get_categories_for_org', { p_org_id: orgId })),
    safe(supabase.rpc('get_subcategories_for_org', { p_org_id: orgId })),
    safe(supabase.from('credit_cards').select('name, brand, last_four_digits, closing_day, due_day').eq('organization_id', orgId).eq('is_active', true)),
    safe(supabase.from('contas_pagar')
      .select('descricao, fornecedor, valor, data_vencimento, status, recurrence_group_id, parcela_atual, total_parcelas')
      .eq('organization_id', orgId).neq('status', 'cancelado')
      .order('data_vencimento', { ascending: false }).limit(80)),
    safe(supabase.from('contas_receber')
      .select('descricao, cliente, valor, data_vencimento, status, recurrence_group_id, parcela_atual, total_parcelas')
      .eq('organization_id', orgId).neq('status', 'cancelado')
      .order('data_vencimento', { ascending: false }).limit(80)),
    safe(supabase.from('budgets').select('category, monthly_limit').eq('organization_id', orgId).eq('month_year', mes)),
    safe(supabase.from('goals').select('title, target_amount, current_amount').eq('organization_id', orgId).eq('is_completed', false).limit(10)),
  ])

  // Catálogo: categoria → subcategorias (dado, sem ordenação que empurre favorito).
  const subsByCat = new Map<string, string[]>()
  for (const s of ((subs as any[]) || [])) {
    const key = String(s.categoria_slug ?? s.categoria ?? '')
    if (!key) continue
    const list = subsByCat.get(key) ?? []
    list.push(String(s.nome))
    subsByCat.set(key, list)
  }
  const catalogo = ((cats as any[]) || []).map((c: any) => ({
    categoria: String(c.nome),
    subcategorias: subsByCat.get(String(c.slug ?? '')) ?? [],
  }))

  const pagarRows = ((pagar as any[]) || [])
  const receberRows = ((receber as any[]) || [])

  // Contrapartes já usadas — é o que faz um nome dito no chat ser reconhecido de primeira.
  const nomes = new Set<string>()
  for (const r of [...pagarRows, ...receberRows]) {
    for (const v of [r.fornecedor, r.cliente, r.descricao]) {
      const t = String(v ?? '').trim()
      if (t.length >= 3) nomes.add(t)
    }
  }

  // Séries com parcela pendente (nome + quantas faltam), sem reconciliar nada.
  const series = new Map<string, { nome: string; direcao: 'pagar' | 'receber'; parcelas_restantes: number }>()
  const collectSeries = (rows: any[], direcao: 'pagar' | 'receber') => {
    for (const r of rows) {
      if (!r.recurrence_group_id || !r.total_parcelas) continue
      const pago = direcao === 'pagar' ? r.status === 'pago' : r.status === 'recebido'
      if (pago) continue
      const key = `${direcao}:${r.recurrence_group_id}`
      const cur = series.get(key) ?? {
        nome: String(r.descricao ?? r.fornecedor ?? r.cliente ?? '').trim(),
        direcao,
        parcelas_restantes: 0,
      }
      cur.parcelas_restantes += 1
      series.set(key, cur)
    }
  }
  collectSeries(pagarRows, 'pagar')
  collectSeries(receberRows, 'receber')

  const lancamentos_recentes = [
    ...pagarRows.slice(0, 12).map((r) => ({
      descricao: String(r.descricao ?? r.fornecedor ?? ''),
      valor: num(r.valor), direcao: 'pagar' as const, data: r.data_vencimento ?? null, status: r.status ?? null,
    })),
    ...receberRows.slice(0, 12).map((r) => ({
      descricao: String(r.descricao ?? r.cliente ?? ''),
      valor: num(r.valor), direcao: 'receber' as const, data: r.data_vencimento ?? null, status: r.status ?? null,
    })),
  ]

  const noMes = (r: any) => String(r.data_vencimento ?? '') >= inicioMes && String(r.data_vencimento ?? '') <= fimMes
  const resumo_mes = {
    despesas_pagas: pagarRows.filter((r) => noMes(r) && r.status === 'pago').reduce((s, r) => s + num(r.valor), 0),
    receitas_recebidas: receberRows.filter((r) => noMes(r) && r.status === 'recebido').reduce((s, r) => s + num(r.valor), 0),
    a_pagar: pagarRows.filter((r) => noMes(r) && r.status !== 'pago').reduce((s, r) => s + num(r.valor), 0),
    a_receber: receberRows.filter((r) => noMes(r) && r.status !== 'recebido').reduce((s, r) => s + num(r.valor), 0),
  }

  return {
    hoje,
    mes_corrente: mes,
    organizacao: { id: orgId, nome: (org as any)?.name ?? null, plano: (org as any)?.plan_status ?? null },
    usuario: { nome: userName },
    catalogo,
    cartoes: ((cards as any[]) || []).map((c) => ({
      nome: String(c.name), bandeira: c.brand ?? null, final: c.last_four_digits ?? null,
      fecha_dia: c.closing_day ?? null, vence_dia: c.due_day ?? null,
    })),
    contrapartes: [...nomes].slice(0, 120),
    series_em_aberto: [...series.values()].filter((s) => s.nome).slice(0, 25),
    lancamentos_recentes,
    orcamentos_ativos: ((budgets as any[]) || []).map((b) => ({ categoria: String(b.category), limite: num(b.monthly_limit) })),
    metas_ativas: ((goals as any[]) || []).map((g) => ({ titulo: String(g.title), alvo: num(g.target_amount), atual: num(g.current_amount) })),
    resumo_mes,
    capacidades_web: CAPACIDADES,
  }
}

/** Serialização enxuta pro prompt: JSON puro, sem prosa em volta. */
export function renderEnvelopeBlock(env: AssistantEnvelope): string {
  return `<CONTEXTO_FACTUAL>\n${JSON.stringify(env)}\n</CONTEXTO_FACTUAL>`
}
