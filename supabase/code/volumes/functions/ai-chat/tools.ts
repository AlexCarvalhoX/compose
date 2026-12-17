/**
 * Toolbelt do /assistente — agente Gemini full-power, somente leitura.
 *
 * Cada tool aceita orgId injetado pelo handler e parâmetros validados.
 * Reaproveita helpers do _shared/whatsapp/ (fuzzy, lexicon, normalização).
 *
 * Princípios:
 * - Read-only. Escrita continua via WhatsApp/UI.
 * - Datas sempre via dateUtils (todayBRT/currentMonthBRT).
 * - Limites de linhas por query (≤50) pra controlar custo de token.
 * - Se a tool não consegue responder, retorna { error: string } pra IA explicar humanamente.
 */

import { todayBRT, currentMonthBRT } from '../_shared/dateUtils.ts'
import { stripAccents, normalizeToken } from '../_shared/whatsapp/fuzzy-finance.ts'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'
import { buildFinancialPortrait } from '../_shared/financialPortrait.ts'
import { normalizeCategoriaSlug } from '../_shared/categorySlug.ts'

// ─── Helpers ────────────────────────────────────────────────────────────────

function monthRange(monthOffset: number = 0): { start: string; end: string } {
  const today = todayBRT()
  const [y, m] = today.split('-').map(Number)
  const target = new Date(Date.UTC(y, m - 1 + monthOffset, 1))
  const ty = target.getUTCFullYear()
  const tm = target.getUTCMonth() + 1
  const start = `${ty}-${String(tm).padStart(2, '0')}-01`
  const lastDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate()
  const end = `${ty}-${String(tm).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  return { start, end }
}

function escapeForIlike(value: string): string {
  return value.replace(/[%_]/g, (m) => `\\${m}`)
}

function pctVar(cur: number, prev: number): number {
  if (prev === 0) return cur > 0 ? 100 : 0
  return Math.round(((cur - prev) / prev) * 1000) / 10
}

// Aliases para fornecedores cuja descrição no extrato/cartão diverge do nome comum.
// Quando o usuário busca por "meta" ou "facebook", também varremos "facebk", "fb*ads" etc.
const VENDOR_ALIASES: Record<string, string[]> = {
  meta: ['meta', 'facebook', 'facebk', 'fb ads', 'fbads', 'meta platforms', 'meta ads', 'instagram', 'whatsapp ads'],
  facebook: ['meta', 'facebook', 'facebk', 'fb ads', 'fbads', 'meta platforms', 'meta ads', 'instagram'],
  'meta ads': ['meta', 'facebook', 'facebk', 'fb ads', 'fbads', 'meta platforms', 'meta ads'],
  google: ['google', 'googl', 'googleads', 'google ads', 'google llc', 'youtube'],
  'google ads': ['google', 'googl', 'googleads', 'google ads', 'google llc'],
  uber: ['uber', 'uber trip', 'uber eats', 'uber*'],
  ifood: ['ifood', 'ifd', 'ifd*', 'ifood*'],
  netflix: ['netflix', 'nflx'],
  amazon: ['amazon', 'amzn', 'amazon prime', 'aws'],
  spotify: ['spotify', 'spot'],
  apple: ['apple', 'apple.com', 'itunes', 'icloud'],
}

function expandSearchTerms(text: string): string[] {
  const norm = normalizeToken(text)
  if (!norm) return []
  // Quebra a query por "e"/"ou"/vírgula pra capturar buscas compostas tipo "meta ads e facebook".
  const parts = norm.split(/\s+(?:e|ou|and|or)\s+|[,/+]/).map((p) => p.trim()).filter(Boolean)
  const terms = new Set<string>()
  const seed = parts.length ? parts : [norm]
  for (const part of seed) {
    terms.add(part)
    if (VENDOR_ALIASES[part]) {
      for (const alias of VENDOR_ALIASES[part]) terms.add(normalizeToken(alias))
    } else {
      // Match parcial em chave de alias (ex: "meta ads e facebook" → seed "meta ads" cai aqui também)
      for (const [key, aliases] of Object.entries(VENDOR_ALIASES)) {
        if (part.includes(key) || key.includes(part)) {
          for (const alias of aliases) terms.add(normalizeToken(alias))
        }
      }
    }
  }
  return Array.from(terms).filter(Boolean)
}

function applyTextFilter<T extends Record<string, any>>(
  rows: T[],
  text: string,
  fields: string[]
): T[] {
  const terms = expandSearchTerms(text)
  if (!terms.length) return rows
  return rows.filter((row) =>
    fields.some((f) => {
      const hay = normalizeToken(String(row[f] ?? ''))
      return hay && terms.some((t) => hay.includes(t))
    })
  )
}

function formatCardLabel(card: { name?: string; brand?: string | null; last_four_digits?: string | null } | null | undefined): string | null {
  if (!card) return null
  const name = card.name || card.brand || 'Cartão'
  return card.last_four_digits ? `${name} •••• ${card.last_four_digits}` : name
}

// ─── Tool definitions (OpenAI-compatible) ────────────────────────────────────

export const TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'search_transactions',
      description:
        'Busca livre em despesas (contas_pagar) e/ou receitas (contas_receber). Use SEMPRE que o usuário citar um nome (loja, fornecedor, descrição), categoria/subcategoria específica, intervalo de datas customizado ou faixa de valores. Faz fuzzy match em descricao/fornecedor/cliente/apelido/categoria/subcategoria.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['pagar', 'receber', 'ambos'], description: 'pagar=despesas, receber=receitas, ambos=os dois' },
          text: { type: 'string', description: 'Texto livre pra buscar (nome de loja, fornecedor, descrição, palavra-chave). Ex: "Super da Praia", "uber", "salário".' },
          category: { type: 'string', description: 'Filtrar por categoria exata (ex: Alimentação, Transporte).' },
          subcategory: { type: 'string', description: 'Filtrar por subcategoria.' },
          status: { type: 'string', enum: ['pendente', 'pago', 'recebido', 'atrasado', 'cancelado', 'todos'], description: 'Filtro de status. Default=todos.' },
          date_from: { type: 'string', description: 'Data inicial YYYY-MM-DD (vencimento ou pagamento).' },
          date_to: { type: 'string', description: 'Data final YYYY-MM-DD.' },
          year: { type: 'number', description: 'Atalho: ano inteiro (ex: 2026). Sobrescreve date_from/date_to.' },
          month_offset: { type: 'number', description: 'Atalho: 0=mês atual, -1=mês passado.' },
          min_value: { type: 'number' },
          max_value: { type: 'number' },
          credit_card_id: { type: 'string', description: 'UUID do cartão (obtido via query_credit_cards).' },
          date_field: { type: 'string', enum: ['vencimento', 'compra', 'pagamento', 'billing_month'], description: 'Campo usado no filtro de data. Default=vencimento. Use "billing_month" + month_offset=0 quando o usuário pergunta por gastos no cartão (ex: "quanto gastei com Meta") sem citar período — captura tudo da fatura corrente, mesmo com vencimento em outro mês.' },
          limit: { type: 'number', description: 'Máximo de itens (default 30, máx 50).' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'finance_summary',
      description: 'Resumo financeiro flexível por período (mês, ano, intervalo). Pode quebrar por categoria, subcategoria, fornecedor ou forma de pagamento. Use para "quanto gastei em X?", "resumo do mês", "totais por categoria".',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['pagar', 'receber', 'ambos'] },
          date_from: { type: 'string' },
          date_to: { type: 'string' },
          month_offset: { type: 'number', description: '0=atual, -1=passado, etc.' },
          year: { type: 'number', description: 'Ano inteiro (ex: 2026).' },
          breakdown_by: {
            type: 'string',
            enum: ['none', 'category', 'subcategory', 'fornecedor', 'cliente', 'forma_pagamento'],
            description: 'Como agrupar. Default=none (apenas total).',
          },
          top_n: { type: 'number', description: 'Top N do breakdown (default 10).' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'compare_periods',
      description: 'Compara dois períodos arbitrários (mês A vs mês B, ano vs ano, etc.) com variação % por categoria. Use para "comparei meu mês com o anterior?", "evolução", "gastei mais ou menos?".',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['pagar', 'receber', 'ambos'], description: 'Default=pagar (despesas).' },
          period_a: { type: 'object', properties: { date_from: { type: 'string' }, date_to: { type: 'string' }, month_offset: { type: 'number' } } },
          period_b: { type: 'object', properties: { date_from: { type: 'string' }, date_to: { type: 'string' }, month_offset: { type: 'number' } } },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_credit_cards',
      description: 'Cartões de crédito do usuário: limites, fatura corrente e próximas, gastos por cartão. Pode listar itens de uma fatura específica (billing_month).',
      parameters: {
        type: 'object',
        properties: {
          card_name_filter: { type: 'string', description: 'Filtro fuzzy pelo nome do cartão (ex: "nubank", "itaú").' },
          include_invoice_items: { type: 'boolean', description: 'Se true, inclui as compras da fatura indicada em billing_month.' },
          billing_month: { type: 'string', description: 'YYYY-MM da fatura desejada. Default=mês corrente.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_investments',
      description: 'Carteira de investimentos: patrimônio, rentabilidade total, ativos individuais, alocação por tipo, vencimentos próximos.',
      parameters: {
        type: 'object',
        properties: {
          ticker_filter: { type: 'string', description: 'Filtra por ticker ou nome do ativo.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_goals_and_dreams',
      description: 'Metas e sonhos financeiros: progresso, prazos, valor mensal recomendado, quanto falta.',
      parameters: {
        type: 'object',
        properties: {
          name_filter: { type: 'string', description: 'Filtra por nome/título da meta.' },
          include_completed: { type: 'boolean' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_budgets',
      description: 'Orçamento mensal: limites por categoria, consumo, % usado, categorias estouradas.',
      parameters: {
        type: 'object',
        properties: {
          month_offset: { type: 'number', description: '0=mês atual, -1=mês passado.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_recurring',
      description: 'Lançamentos recorrentes ativos (despesas e receitas): próximos vencimentos e valores.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['pagar', 'receber', 'ambos'] },
          horizon_days: { type: 'number', description: 'Janela de dias futuros (default 30).' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_overview',
      description: 'Snapshot global: saldo do mês, contas próximas (7/15/30 dias), atrasadas, top 3 categorias do mês, total investido, qtd metas ativas.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_installment_series',
      description:
        'Resumo COMPLETO de uma série de parcelas (parcelamento de venda, compra, financiamento). Use SEMPRE que o usuário perguntar "quantas parcelas pagas/faltam", "quanto falta da venda/compra de X", "resumo do parcelamento", "última parcela". Ignora janela de mês — varre toda a base. Agrupa por recurrence_group_id e devolve total/pagas/pendentes/outliers/próximas.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Nome/descrição da contraparte ou da série (ex: "alesson", "venda pc", "financiamento carro"). Fuzzy match em descricao/cliente/fornecedor/apelido.' },
          direction: { type: 'string', enum: ['pagar', 'receber', 'ambos'], description: 'Default=ambos. Use "receber" pra vendas parceladas, "pagar" pra compras parceladas.' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_capabilities',
      description: 'Lista o que a Axia IA sabe fazer/responder. Use quando o usuário perguntar "o que você sabe?", "o que posso te perguntar?", "quais suas funções?".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_savings_portrait',
      description: 'Retrato financeiro em níveis (0..4) para responder "onde posso economizar?", "como cortar gastos?", "como sobrar dinheiro?". Traz gastos por categoria, compromissos/dívidas com ordem de quitação (menor saldo primeiro), item agrupado, tendência vs meses anteriores, orçamentos e metas.',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'Mês alvo em YYYY-MM. Omita para usar o mês corrente.' },
        },
        required: [],
      },
    },
  },
]
export async function execQuerySavingsPortrait(supabase: any, orgId: string, args: any = {}) {
  const month = typeof args?.month === 'string' && /^\d{4}-\d{2}$/.test(args.month)
    ? args.month
    : undefined
  return await buildFinancialPortrait(supabase, orgId, { month })
}


// ─── Executors ───────────────────────────────────────────────────────────────

function resolveDateRange(args: any): { start: string; end: string } {
  if (args.year && !args.date_from && !args.date_to) {
    return { start: `${args.year}-01-01`, end: `${args.year}-12-31` }
  }
  if (args.date_from || args.date_to) {
    return { start: args.date_from || '1900-01-01', end: args.date_to || '2999-12-31' }
  }
  return monthRange(args.month_offset ?? 0)
}

export async function execSearchTransactions(supabase: any, orgId: string, args: any) {
  const direction = args.direction || 'pagar'
  const { start, end } = resolveDateRange(args)
  const limit = Math.min(50, args.limit ?? 30)
  const dateField: 'vencimento' | 'compra' | 'pagamento' | 'billing_month' = args.date_field || 'vencimento'

  // Mapa de cartões pra enriquecer cada item com o nome (pagar apenas).
  let cardMap: Map<string, { name: string; brand: string | null; last_four_digits: string | null }> = new Map()
  if (direction === 'pagar' || direction === 'ambos') {
    const { data: cards } = await supabase
      .from('credit_cards')
      .select('id, name, brand, last_four_digits')
      .eq('organization_id', orgId)
    cardMap = new Map((cards || []).map((c: any) => [c.id, { name: c.name, brand: c.brand, last_four_digits: c.last_four_digits }]))
  }

  const targets: Array<{ table: 'contas_pagar' | 'contas_receber'; counterpartyField: 'fornecedor' | 'cliente' }> = []
  if (direction === 'pagar' || direction === 'ambos') targets.push({ table: 'contas_pagar', counterpartyField: 'fornecedor' })
  if (direction === 'receber' || direction === 'ambos') targets.push({ table: 'contas_receber', counterpartyField: 'cliente' })

  const allItems: any[] = []
  for (const t of targets) {
    const fields = t.table === 'contas_pagar'
      ? 'id, descricao, valor, data_compra, data_vencimento, data_pagamento, status, categoria, subcategoria, fornecedor, apelido, credit_card_id, billing_month, parcela_atual, total_parcelas'
      : 'id, descricao, valor, data_vencimento, data_recebimento, status, categoria, subcategoria, cliente'

    let q = supabase.from(t.table).select(fields).eq('organization_id', orgId)

    // Aplica o campo de data correto. billing_month só faz sentido em contas_pagar.
    if (dateField === 'billing_month' && t.table === 'contas_pagar') {
      // Usa o mês corrente (ou month_offset) calculado em start; extrai YYYY-MM.
      const billingMonth = start.slice(0, 7)
      q = q.eq('billing_month', billingMonth).order('data_vencimento', { ascending: false })
    } else if (dateField === 'compra' && t.table === 'contas_pagar') {
      q = q.gte('data_compra', start).lte('data_compra', end).order('data_compra', { ascending: false })
    } else if (dateField === 'pagamento') {
      const payCol = t.table === 'contas_pagar' ? 'data_pagamento' : 'data_recebimento'
      q = q.gte(payCol, start).lte(payCol, end).order(payCol, { ascending: false })
    } else {
      q = q.gte('data_vencimento', start).lte('data_vencimento', end).order('data_vencimento', { ascending: false })
    }
    q = q.limit(args.text ? 200 : limit) // se há texto, puxa mais pra filtrar fuzzy

    if (args.category) q = q.ilike('categoria', escapeForIlike(args.category))
    if (args.subcategory) q = q.ilike('subcategoria', escapeForIlike(args.subcategory))
    if (args.status && args.status !== 'todos') q = q.eq('status', args.status)
    if (args.min_value != null) q = q.gte('valor', args.min_value)
    if (args.max_value != null) q = q.lte('valor', args.max_value)
    if (args.credit_card_id && t.table === 'contas_pagar') q = q.eq('credit_card_id', args.credit_card_id)

    const { data, error } = await q
    if (error) return { error: `Falha ao buscar ${t.table}: ${error.message}` }

    let rows = (data || []).map((r: any) => ({ ...r, _direction: t.table === 'contas_pagar' ? 'despesa' : 'receita', _counterparty: r[t.counterpartyField] }))
    if (args.text) {
      rows = applyTextFilter(rows, args.text, ['descricao', 'fornecedor', 'cliente', 'apelido', 'categoria', 'subcategoria'])
    }
    allItems.push(...rows.slice(0, limit))
  }

  const total = allItems.reduce((s: number, r: any) => s + Number(r.valor || 0), 0)

  // Agregação por cartão (só itens com credit_card_id).
  const cardAgg = new Map<string, { cartao: string; total: number; count: number }>()
  let semCartaoTotal = 0
  let semCartaoCount = 0
  for (const r of allItems) {
    if (r._direction !== 'despesa') continue
    const card = r.credit_card_id ? cardMap.get(r.credit_card_id) : null
    const label = formatCardLabel(card)
    if (label) {
      const cur = cardAgg.get(label) || { cartao: label, total: 0, count: 0 }
      cur.total += Number(r.valor || 0)
      cur.count += 1
      cardAgg.set(label, cur)
    } else if (r.credit_card_id || cardMap.size > 0) {
      // Só conta "sem cartão" pra despesas; ignora se a org não tem cartão nenhum.
      semCartaoTotal += Number(r.valor || 0)
      semCartaoCount += 1
    }
  }
  const por_cartao = Array.from(cardAgg.values()).sort((a, b) => b.total - a.total)
  if (semCartaoCount > 0) por_cartao.push({ cartao: 'Sem cartão', total: semCartaoTotal, count: semCartaoCount })

  return {
    period: { from: start, to: end },
    date_field: dateField,
    filters: { text: args.text || null, category: args.category || null, subcategory: args.subcategory || null, status: args.status || null },
    count: allItems.length,
    total,
    por_cartao,
    items: allItems.map((r: any) => {
      const card = r.credit_card_id ? cardMap.get(r.credit_card_id) : null
      return {
        tipo: r._direction,
        descricao: r.descricao,
        apelido: r.apelido,
        contraparte: r._counterparty,
        valor: Number(r.valor),
        categoria: r.categoria,
        subcategoria: r.subcategoria,
        compra: r.data_compra || null,
        vencimento: r.data_vencimento,
        pagamento: r.data_pagamento || r.data_recebimento,
        status: r.status,
        parcela: r.parcela_atual && r.total_parcelas ? `${r.parcela_atual}/${r.total_parcelas}` : null,
        fatura: r.billing_month,
        cartao: formatCardLabel(card),
      }
    }),
  }
}

export async function execFinanceSummary(supabase: any, orgId: string, args: any) {
  const { start, end } = resolveDateRange(args)
  const direction = args.direction || 'pagar'
  const breakdownBy = args.breakdown_by || 'none'
  const topN = args.top_n ?? 10

  async function loadFor(table: 'contas_pagar' | 'contas_receber') {
    const { data, error } = await fetchAllRows(() => supabase.from(table)
      .select('valor, categoria, subcategoria, fornecedor, cliente, forma_pagamento, status')
      .eq('organization_id', orgId)
      .gte('data_vencimento', start).lte('data_vencimento', end)
      .order('id'))
    if (error) return { rows: [], error: error.message }
    return { rows: data || [], error: null }
  }

  const result: any = { period: { from: start, to: end }, direction }
  const tables: Array<'contas_pagar' | 'contas_receber'> = []
  if (direction === 'pagar' || direction === 'ambos') tables.push('contas_pagar')
  if (direction === 'receber' || direction === 'ambos') tables.push('contas_receber')

  for (const tbl of tables) {
    const { rows, error } = await loadFor(tbl)
    if (error) return { error: `Falha em ${tbl}: ${error}` }
    const key = tbl === 'contas_pagar' ? 'despesas' : 'receitas'
    const total = rows.reduce((s: number, r: any) => s + Number(r.valor), 0)
    const block: any = { total, count: rows.length }

    if (breakdownBy !== 'none') {
      const fieldMap: Record<string, string> = {
        category: 'categoria', subcategory: 'subcategoria', fornecedor: 'fornecedor',
        cliente: 'cliente', forma_pagamento: 'forma_pagamento',
      }
      const field = fieldMap[breakdownBy]
      const map: Record<string, { total: number; count: number }> = {}
      for (const r of rows) {
        const k = (r as any)[field] || 'sem_classificacao'
        map[k] = map[k] || { total: 0, count: 0 }
        map[k].total += Number(r.valor)
        map[k].count++
      }
      block.breakdown = Object.entries(map)
        .map(([nome, v]) => ({ nome, total: v.total, count: v.count, pct: total > 0 ? Math.round((v.total / total) * 1000) / 10 : 0 }))
        .sort((a: any, b: any) => b.total - a.total)
        .slice(0, topN)
    }
    result[key] = block
  }

  if (direction === 'ambos' && result.despesas && result.receitas) {
    result.saldo = result.receitas.total - result.despesas.total
  }
  return result
}

export async function execComparePeriods(supabase: any, orgId: string, args: any) {
  const direction = args.direction || 'pagar'
  const a = resolveDateRange(args.period_a || { month_offset: 0 })
  const b = resolveDateRange(args.period_b || { month_offset: -1 })

  const sumA = await execFinanceSummary(supabase, orgId, { direction, date_from: a.start, date_to: a.end, breakdown_by: 'category', top_n: 50 })
  const sumB = await execFinanceSummary(supabase, orgId, { direction, date_from: b.start, date_to: b.end, breakdown_by: 'category', top_n: 50 })

  const blockA = sumA.despesas || sumA.receitas || {}
  const blockB = sumB.despesas || sumB.receitas || {}
  const map: Record<string, { a: number; b: number }> = {}
  for (const c of (blockA.breakdown || [])) { map[c.nome] = map[c.nome] || { a: 0, b: 0 }; map[c.nome].a = c.total }
  for (const c of (blockB.breakdown || [])) { map[c.nome] = map[c.nome] || { a: 0, b: 0 }; map[c.nome].b = c.total }
  const categories = Object.entries(map)
    .map(([nome, v]) => ({ nome, period_a: v.a, period_b: v.b, variacao_pct: pctVar(v.a, v.b) }))
    .sort((x: any, y: any) => Math.abs(y.variacao_pct) - Math.abs(x.variacao_pct))
    .slice(0, 15)

  return {
    direction,
    period_a: { ...a, total: blockA.total || 0, count: blockA.count || 0 },
    period_b: { ...b, total: blockB.total || 0, count: blockB.count || 0 },
    variacao_total_pct: pctVar(blockA.total || 0, blockB.total || 0),
    categories,
  }
}

export async function execQueryCreditCards(supabase: any, orgId: string, args: any) {
  let cardsQ = supabase.from('credit_cards')
    .select('id, name, brand, credit_limit, closing_day, due_day, last_four_digits')
    .eq('organization_id', orgId)
    .eq('is_active', true)
  const { data: cards, error } = await cardsQ
  if (error) return { error: `Falha ao buscar cartões: ${error.message}` }
  let list = cards || []
  if (args.card_name_filter) {
    list = applyTextFilter(list, args.card_name_filter, ['name', 'brand', 'last_four_digits'])
  }
  if (list.length === 0) return { qtd_cartoes: 0, cartoes: [] }

  const billingMonth = args.billing_month || currentMonthBRT()
  const result: any[] = []

  for (const card of list) {
    // Fatura por billing_month
    const { data: invoice } = await supabase.from('contas_pagar')
      .select('valor, descricao, data_vencimento, categoria, subcategoria, fornecedor, parcela_atual, total_parcelas, status')
      .eq('organization_id', orgId)
      .eq('credit_card_id', card.id)
      .eq('billing_month', billingMonth)
      .order('data_vencimento', { ascending: false })
      .limit(args.include_invoice_items ? 100 : 1)

    const invoiceTotal = (invoice || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

    result.push({
      id: card.id,
      nome: card.name,
      bandeira: card.brand,
      ultimos_digitos: card.last_four_digits,
      limite: Number(card.credit_limit),
      fecha_dia: card.closing_day,
      vence_dia: card.due_day,
      fatura: {
        billing_month: billingMonth,
        total: invoiceTotal,
        qtd_compras: (invoice || []).length,
        ...(args.include_invoice_items
          ? {
              compras: (invoice || []).map((r: any) => ({
                descricao: r.descricao, fornecedor: r.fornecedor, valor: Number(r.valor),
                categoria: r.categoria, subcategoria: r.subcategoria,
                vencimento: r.data_vencimento, status: r.status,
                parcela: r.parcela_atual && r.total_parcelas ? `${r.parcela_atual}/${r.total_parcelas}` : null,
              })),
            }
          : {}),
      },
      disponivel: Number(card.credit_limit) - invoiceTotal,
      uso_pct: Number(card.credit_limit) > 0 ? Math.round((invoiceTotal / Number(card.credit_limit)) * 1000) / 10 : 0,
    })
  }

  return {
    qtd_cartoes: result.length,
    billing_month: billingMonth,
    limite_total: result.reduce((s: number, c: any) => s + c.limite, 0),
    fatura_total: result.reduce((s: number, c: any) => s + c.fatura.total, 0),
    cartoes: result,
  }
}

export async function execQueryInvestments(supabase: any, orgId: string, args: any) {
  let q = supabase.from('investments')
    .select('name, type, ticker, current_value, initial_value, quantity, purpose, institution, maturity_date')
    .eq('organization_id', orgId)
    .eq('is_active', true)
    .order('current_value', { ascending: false })
    .limit(50)
  const { data, error } = await q
  if (error) return { error: `Falha ao buscar investimentos: ${error.message}` }
  let items = data || []
  if (args.ticker_filter) {
    items = applyTextFilter(items, args.ticker_filter, ['ticker', 'name', 'type'])
  }

  const totalInvested = items.reduce((s: number, i: any) => s + Number(i.initial_value), 0)
  const totalCurrent = items.reduce((s: number, i: any) => s + Number(i.current_value), 0)
  const totalProfit = totalCurrent - totalInvested
  const profitPct = totalInvested > 0 ? Math.round((totalProfit / totalInvested) * 10000) / 100 : 0

  const byType: Record<string, { count: number; total: number }> = {}
  items.forEach((i: any) => {
    const t = i.type || 'outros'
    byType[t] = byType[t] || { count: 0, total: 0 }
    byType[t].count++
    byType[t].total += Number(i.current_value)
  })

  const today = todayBRT()
  const upcomingMaturity = items
    .filter((i: any) => i.maturity_date && i.maturity_date >= today)
    .sort((a: any, b: any) => (a.maturity_date < b.maturity_date ? -1 : 1))
    .slice(0, 5)
    .map((i: any) => ({ nome: i.name, ticker: i.ticker, vencimento: i.maturity_date, valor_atual: Number(i.current_value) }))

  return {
    total_investido: totalInvested,
    valor_atual: totalCurrent,
    lucro: totalProfit,
    rentabilidade_pct: profitPct,
    qtd_ativos: items.length,
    por_tipo: byType,
    proximos_vencimentos: upcomingMaturity,
    ativos: items.map((i: any) => ({
      nome: i.name, tipo: i.type, ticker: i.ticker,
      valor_atual: Number(i.current_value),
      valor_investido: Number(i.initial_value),
      quantidade: Number(i.quantity),
      rentabilidade_pct: Number(i.initial_value) > 0 ? Math.round(((Number(i.current_value) - Number(i.initial_value)) / Number(i.initial_value)) * 10000) / 100 : 0,
      finalidade: i.purpose, instituicao: i.institution, vencimento: i.maturity_date,
    })),
  }
}

export async function execQueryGoals(supabase: any, orgId: string, args: any) {
  let q = supabase.from('goals')
    .select('id, title, target_amount, current_amount, deadline, category, is_completed, icon')
    .eq('organization_id', orgId)
    .order('priority', { ascending: true })
    .limit(50)
  const { data, error } = await q
  if (error) return { error: `Falha ao buscar metas: ${error.message}` }
  let items = data || []
  if (args.name_filter) items = applyTextFilter(items, args.name_filter, ['title', 'category'])
  if (!args.include_completed) items = items.filter((g: any) => !g.is_completed)

  const today = todayBRT()
  return {
    qtd_total: items.length,
    metas: items.map((g: any) => {
      const target = Number(g.target_amount)
      const current = Number(g.current_amount)
      const falta = Math.max(0, target - current)
      const pct = target > 0 ? Math.round((current / target) * 1000) / 10 : 0
      let mesesRestantes: number | null = null
      if (g.deadline) {
        const [y, m, d] = g.deadline.split('-').map(Number)
        const [ty, tm, td] = today.split('-').map(Number)
        mesesRestantes = (y - ty) * 12 + (m - tm) + (d >= td ? 0 : -1)
      }
      const recomendado = mesesRestantes && mesesRestantes > 0 ? Math.ceil(falta / mesesRestantes) : null
      return {
        titulo: g.title, categoria: g.category, prazo: g.deadline,
        alvo: target, acumulado: current, falta, progresso_pct: pct,
        meses_restantes: mesesRestantes,
        contribuicao_mensal_atual: null,
        contribuicao_mensal_recomendada: recomendado,
        concluida: !!g.is_completed,
      }
    }),
  }
}

export async function execQueryBudgets(supabase: any, orgId: string, args: any) {
  const offset = args.month_offset ?? 0
  const today = todayBRT()
  const [y, m] = today.split('-').map(Number)
  const target = new Date(Date.UTC(y, m - 1 + offset, 1))
  const monthYear = `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}`
  const { start, end } = monthRange(offset)

  const { data: budgets, error } = await supabase.from('budgets')
    .select('category, subcategoria, monthly_limit, combined_categories')
    .eq('organization_id', orgId)
    .eq('month_year', monthYear)
  if (error) return { error: `Falha ao buscar orçamentos: ${error.message}` }
  if (!budgets || budgets.length === 0) return { month_year: monthYear, qtd: 0, mensagem: 'Sem orçamento configurado pra este mês.' }

  const { data: expenses } = await fetchAllRows(() => supabase.from('contas_pagar')
    .select('valor, categoria, subcategoria')
    .eq('organization_id', orgId)
    .gte('data_vencimento', start).lte('data_vencimento', end)
    .neq('status', 'cancelado')
    .order('id'))

  const result = budgets.map((b: any) => {
    const combined = Array.isArray(b.combined_categories) && b.combined_categories.length > 0
      ? b.combined_categories
      : null
    const rules: Array<{ cat: string; sub: string | null }> = combined
      ? combined
        .map((item: any) => ({
          cat: normalizeCategoriaSlug(typeof item === 'string' ? item : item?.category) ?? '',
          sub: normalizeCategoriaSlug(typeof item === 'string' ? null : item?.subcategoria),
        }))
        .filter((r: { cat: string }) => Boolean(r.cat))
      : [{
        cat: normalizeCategoriaSlug(b.category) ?? '',
        sub: normalizeCategoriaSlug(b.subcategoria),
      }].filter((r) => Boolean(r.cat))

    const used = Math.round((expenses || []).reduce((s: number, e: any) => {
      const eCat = normalizeCategoriaSlug(e.categoria) ?? ''
      const eSub = normalizeCategoriaSlug(e.subcategoria)
      const matched = rules.some((r) => r.cat === eCat && (!r.sub || r.sub === eSub))
      return matched ? s + Number(e.valor) : s
    }, 0) * 100) / 100
    const limit = Number(b.monthly_limit)
    const pct = limit > 0 ? Math.round((used / limit) * 1000) / 10 : 0
    const overAmount = used > limit ? Math.round((used - limit) * 100) / 100 : 0
    const overPct = overAmount > 0 && limit > 0 ? Math.round((overAmount / limit) * 100) : 0
    return {
      categoria: b.category,
      subcategoria: b.subcategoria,
      categorias_combinadas: rules.map((r) => (r.sub ? `${r.cat}::${r.sub}` : r.cat)),
      limite: limit,
      usado: used,
      restante: Math.round((limit - used) * 100) / 100,
      passou: overAmount,
      passou_pct: overPct,
      uso_pct: pct,
      status: used > limit || pct >= 100 ? 'estourado' : pct >= 80 ? 'alerta' : 'ok',
    }
  })

  return {
    month_year: monthYear,
    qtd: result.length,
    estourados: result.filter((r: any) => r.status === 'estourado').length,
    em_alerta: result.filter((r: any) => r.status === 'alerta').length,
    orcamentos: result.sort((a: any, b: any) => b.uso_pct - a.uso_pct),
  }
}

export async function execQueryRecurring(supabase: any, orgId: string, args: any) {
  const direction = args.direction || 'ambos'
  const horizon = args.horizon_days ?? 30
  const today = todayBRT()
  const [y, m, d] = today.split('-').map(Number)
  const future = new Date(Date.UTC(y, m - 1, d + horizon)).toISOString().slice(0, 10)

  const out: any = { today, horizon_days: horizon }

  if (direction === 'pagar' || direction === 'ambos') {
    const { data } = await supabase.from('contas_pagar')
      .select('descricao, valor, data_vencimento, categoria, fornecedor, recurrence_frequency, status')
      .eq('organization_id', orgId)
      .eq('recorrente', true)
      .gte('data_vencimento', today).lte('data_vencimento', future)
      .order('data_vencimento', { ascending: true })
      .limit(50)
    out.despesas_recorrentes = (data || []).map((r: any) => ({
      descricao: r.descricao, fornecedor: r.fornecedor, valor: Number(r.valor),
      vencimento: r.data_vencimento, categoria: r.categoria, frequencia: r.recurrence_frequency, status: r.status,
    }))
  }
  if (direction === 'receber' || direction === 'ambos') {
    const { data } = await supabase.from('contas_receber')
      .select('descricao, valor, data_vencimento, categoria, cliente, status')
      .eq('organization_id', orgId)
      .eq('recorrente', true)
      .gte('data_vencimento', today).lte('data_vencimento', future)
      .order('data_vencimento', { ascending: true })
      .limit(50)
    out.receitas_recorrentes = (data || []).map((r: any) => ({
      descricao: r.descricao, cliente: r.cliente, valor: Number(r.valor),
      vencimento: r.data_vencimento, categoria: r.categoria, status: r.status,
    }))
  }
  return out
}

export async function execQueryOverview(supabase: any, orgId: string) {
  const today = todayBRT()
  const { start, end } = monthRange(0)
  const [y, m, d] = today.split('-').map(Number)
  const in7 = new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10)
  const in30 = new Date(Date.UTC(y, m - 1, d + 30)).toISOString().slice(0, 10)

  const [{ data: pagas }, { data: recebidas }, { data: pending }, { data: invs }, { data: gls }] = await Promise.all([
    supabase.from('contas_pagar').select('valor, categoria').eq('organization_id', orgId).eq('status', 'pago').gte('data_pagamento', start).lte('data_pagamento', end),
    supabase.from('contas_receber').select('valor').eq('organization_id', orgId).eq('status', 'recebido').gte('data_recebimento', start).lte('data_recebimento', end),
    supabase.from('contas_pagar').select('valor, descricao, data_vencimento, fornecedor').eq('organization_id', orgId).eq('status', 'pendente').lte('data_vencimento', in30).order('data_vencimento', { ascending: true }).limit(30),
    supabase.from('investments').select('current_value').eq('organization_id', orgId).eq('is_active', true),
    supabase.from('goals').select('id').eq('organization_id', orgId).eq('is_completed', false),
  ])

  const totalDespesas = (pagas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)
  const totalReceitas = (recebidas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

  const catMap: Record<string, number> = {}
  for (const r of (pagas || [])) {
    const k = r.categoria || 'sem categoria'
    catMap[k] = (catMap[k] || 0) + Number(r.valor)
  }
  const top3Cats = Object.entries(catMap).sort((a: any, b: any) => b[1] - a[1]).slice(0, 3).map(([nome, total]) => ({ nome, total }))

  const overdue = (pending || []).filter((p: any) => p.data_vencimento < today)
  const next7 = (pending || []).filter((p: any) => p.data_vencimento >= today && p.data_vencimento <= in7)

  return {
    today,
    mes_corrente: { receitas: totalReceitas, despesas: totalDespesas, saldo: totalReceitas - totalDespesas },
    contas_atrasadas: { qtd: overdue.length, total: overdue.reduce((s: number, r: any) => s + Number(r.valor), 0), itens: overdue.slice(0, 5).map((r: any) => ({ descricao: r.descricao, fornecedor: r.fornecedor, vencimento: r.data_vencimento, valor: Number(r.valor) })) },
    proximos_7_dias: { qtd: next7.length, total: next7.reduce((s: number, r: any) => s + Number(r.valor), 0) },
    proximos_30_dias: { qtd: (pending || []).length, total: (pending || []).reduce((s: number, r: any) => s + Number(r.valor), 0) },
    top_3_categorias_mes: top3Cats,
    investimentos_total: (invs || []).reduce((s: number, i: any) => s + Number(i.current_value), 0),
    metas_ativas: (gls || []).length,
  }
}

export function execQueryCapabilities() {
  return {
    sou: 'Axia IA — concierge financeira. Tenho acesso aos dados reais da sua organização e posso responder de várias formas:',
    posso_responder: [
      '🔎 Buscar qualquer despesa ou receita por nome (loja, fornecedor, descrição), categoria, valor ou intervalo de datas — inclusive um ano inteiro.',
      '📊 Resumir gastos/receitas por período, com quebra por categoria, subcategoria, fornecedor ou forma de pagamento.',
      '📈 Comparar dois períodos (mês x mês, ano x ano) com variação % por categoria.',
      '💳 Mostrar limites e faturas dos seus cartões — corrente e próximas — e listar as compras de uma fatura específica.',
      '💼 Detalhar a carteira de investimentos: patrimônio, rentabilidade, alocação por tipo, vencimentos próximos.',
      '🎯 Acompanhar metas e sonhos: progresso, prazo restante, valor mensal recomendado pra atingir.',
      '🧮 Avaliar o orçamento mensal por categoria: limite, consumo, % usado, estourados.',
      '🔁 Listar lançamentos recorrentes nos próximos N dias.',
      '🩺 Dar um snapshot rápido: saldo do mês, contas atrasadas, próximos 7/30 dias, top categorias.',
    ],
    nao_posso: [
      'Criar, editar ou excluir lançamentos pelo chat (use a tela ou o WhatsApp pra isso).',
      'Ler comprovantes (foto/PDF) por aqui — fluxo de mídia é só no WhatsApp.',
      'Enviar mensagens em seu nome ou agendar pagamentos.',
    ],
  }
}

// ─── query_installment_series ────────────────────────────────────────────────
// Varre toda a base por texto, agrupa por recurrence_group_id e devolve resumo
// completo de cada série (total / pagas / pendentes / próximas / outliers).
export async function execQueryInstallmentSeries(supabase: any, orgId: string, args: any) {
  const text: string = (args?.text || '').trim()
  if (!text) return { error: 'Informe um nome ou descrição (ex: "alesson", "venda pc").' }
  const direction: 'pagar' | 'receber' | 'ambos' = args?.direction || 'ambos'

  type Row = {
    id: string
    valor: number
    status: string
    data_vencimento: string
    data_pagamento?: string | null
    data_recebimento?: string | null
    parcela_atual: number | null
    total_parcelas: number | null
    recurrence_group_id: string | null
    descricao: string
    _direction: 'despesa' | 'receita'
    _counterparty: string | null
  }

  const tables: Array<{ table: 'contas_pagar' | 'contas_receber'; counterpartyField: 'fornecedor' | 'cliente' }> = []
  if (direction === 'pagar' || direction === 'ambos') tables.push({ table: 'contas_pagar', counterpartyField: 'fornecedor' })
  if (direction === 'receber' || direction === 'ambos') tables.push({ table: 'contas_receber', counterpartyField: 'cliente' })

  const allRows: Row[] = []
  for (const t of tables) {
    const fields = t.table === 'contas_pagar'
      ? 'id, valor, status, data_vencimento, data_pagamento, parcela_atual, total_parcelas, recurrence_group_id, descricao, fornecedor, apelido'
      : 'id, valor, status, data_vencimento, data_recebimento, parcela_atual, total_parcelas, recurrence_group_id, descricao, cliente'
    const { data, error } = await fetchAllRows(() => supabase
      .from(t.table)
      .select(fields)
      .eq('organization_id', orgId)
      .order('id'), { maxRows: 20_000 })
    if (error) return { error: `Falha ao buscar ${t.table}: ${error.message}` }
    const filtered = applyTextFilter(
      (data || []),
      text,
      t.table === 'contas_pagar' ? ['descricao', 'fornecedor', 'apelido'] : ['descricao', 'cliente'],
    )
    for (const r of filtered) {
      allRows.push({
        id: r.id,
        valor: Number(r.valor || 0),
        status: String(r.status || ''),
        data_vencimento: r.data_vencimento,
        data_pagamento: r.data_pagamento ?? null,
        data_recebimento: r.data_recebimento ?? null,
        parcela_atual: r.parcela_atual ?? null,
        total_parcelas: r.total_parcelas ?? null,
        recurrence_group_id: r.recurrence_group_id ?? null,
        descricao: r.descricao || '',
        _direction: t.table === 'contas_pagar' ? 'despesa' : 'receita',
        _counterparty: t.table === 'contas_pagar' ? (r.fornecedor ?? null) : (r.cliente ?? null),
      })
    }
  }

  if (allRows.length === 0) {
    return { match_count: 0, series: [], note: `Nenhum lançamento encontrado pra "${text}".` }
  }

  // Agrupa por recurrence_group_id (sem grupo vira chave única "_solo:<id>")
  const groups = new Map<string, Row[]>()
  for (const r of allRows) {
    const key = r.recurrence_group_id || `_solo:${r.id}`
    const arr = groups.get(key) || []
    arr.push(r)
    groups.set(key, arr)
  }

  const PAID_STATUS = new Set(['pago', 'recebido'])
  const PENDING_STATUS = new Set(['pendente', 'atrasado'])
  const today = todayBRT()

  function modeOf(nums: number[]): number {
    if (!nums.length) return 0
    const counts = new Map<number, number>()
    for (const n of nums) counts.set(n, (counts.get(n) || 0) + 1)
    let best = nums[0]; let bestC = 0
    for (const [v, c] of counts) if (c > bestC) { best = v; bestC = c }
    return best
  }

  const series = Array.from(groups.entries()).map(([groupId, rows]) => {
    rows.sort((a, b) => (a.parcela_atual ?? 0) - (b.parcela_atual ?? 0) || a.data_vencimento.localeCompare(b.data_vencimento))
    const totalDeclared = Math.max(...rows.map((r) => r.total_parcelas ?? 0), 0)
    const totalParcelas = totalDeclared || rows.length
    const pagas = rows.filter((r) => PAID_STATUS.has(r.status))
    const pendentes = rows.filter((r) => PENDING_STATUS.has(r.status))
    const atrasadas = pendentes.filter((r) => r.data_vencimento < today)
    const antecipadas = pagas.filter((r) => r.data_vencimento > today)
    const valorPadrao = modeOf(rows.map((r) => r.valor))
    const outliers = rows
      .filter((r) => Math.abs(r.valor - valorPadrao) > 0.01)
      .map((r) => ({ parcela: r.parcela_atual, valor: r.valor, vencimento: r.data_vencimento, status: r.status }))
    const proximasPendentes = pendentes
      .slice()
      .sort((a, b) => a.data_vencimento.localeCompare(b.data_vencimento))
      .slice(0, 3)
      .map((r) => ({ parcela: r.parcela_atual, total: r.total_parcelas, valor: r.valor, vencimento: r.data_vencimento, status: r.data_vencimento < today ? 'atrasado' : 'pendente' }))
    const ultimaPaga = pagas
      .slice()
      .sort((a, b) => {
        const da = a.data_pagamento || a.data_recebimento || ''
        const db = b.data_pagamento || b.data_recebimento || ''
        return db.localeCompare(da)
      })[0]

    // Inconsistências detectáveis. A IA deve citar explicitamente, não esconder.
    const inconsistencias: string[] = []
    if (totalDeclared && rows.length > totalDeclared) {
      inconsistencias.push(`existem ${rows.length} parcelas registradas mas total declarado é ${totalDeclared} (${rows.length - totalDeclared} excedente${rows.length - totalDeclared > 1 ? 's' : ''})`)
    }
    if (totalDeclared && rows.length < totalDeclared) {
      inconsistencias.push(`existem ${rows.length} parcelas registradas mas total declarado é ${totalDeclared} (${totalDeclared - rows.length} faltando no banco)`)
    }
    const semStatusReconhecido = rows.filter((r) => !PAID_STATUS.has(r.status) && !PENDING_STATUS.has(r.status))
    if (semStatusReconhecido.length) {
      inconsistencias.push(`${semStatusReconhecido.length} parcela(s) com status "${semStatusReconhecido[0].status}" (não conta como paga nem pendente)`)
    }

    return {
      recurrence_group_id: groupId.startsWith('_solo:') ? null : groupId,
      descricao: rows[0].descricao,
      contraparte: rows[0]._counterparty,
      tipo: rows[0]._direction,
      total_parcelas: totalParcelas,
      parcelas_registradas: rows.length,
      parcelas_pagas: pagas.length,
      parcelas_pendentes: pendentes.length,
      parcelas_atrasadas: atrasadas.length,
      parcelas_antecipadas: antecipadas.length,
      parcelas_faltando_no_banco: Math.max(0, totalParcelas - rows.length),
      valor_padrao: valorPadrao,
      total_pago_recebido: pagas.reduce((s, r) => s + r.valor, 0),
      total_pendente: pendentes.reduce((s, r) => s + r.valor, 0),
      outliers,
      proximas_pendentes: proximasPendentes,
      ultima_paga: ultimaPaga ? {
        parcela: ultimaPaga.parcela_atual,
        valor: ultimaPaga.valor,
        data: ultimaPaga.data_pagamento || ultimaPaga.data_recebimento,
      } : null,
      inconsistencias,
    }
  })

  // Maior série primeiro (mais relevante quando o usuário pergunta "quantas parcelas").
  series.sort((a, b) => b.parcelas_registradas - a.parcelas_registradas)

  return { match_count: allRows.length, series_count: series.length, today, series }
}

