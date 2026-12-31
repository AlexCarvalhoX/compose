/**
 * FRENTE 3 — INTERAÇÃO (Fix 24, passo 12 — isolamento físico real)
 *
 * Domínio: consulta/conversa, metas, orçamentos. NÃO altera dado financeiro
 * existente — apenas lê ou cria estruturas auxiliares (goals, budgets).
 *
 * Sub-frentes:
 *   • CONSULTA  → executeQuery (balance, expenses_month, upcoming_bills, etc.)
 *   • METAS     → executeGoal (create, add_contribution, list, update_target, complete)
 *   • ORÇAMENTO → executeBudget (create, update, delete, list, compare, suggest, alerts)
 *   • SMALLTALK / CLARIFICATION → resolvido no render (sem handler aqui)
 *
 * ⚠️ FRONTEIRAS (validadas por front_isolation_test.ts):
 *   PODE importar de:  ../../../_shared/**, ../../contracts/**,
 *                       ./_helpers/**, ./index.ts (manifesto)
 *   NÃO PODE importar: ./reception.ts, ./edit.ts
 *
 * @see docs/whatsapp-taxonomy.md §"Frente 3 — Interação"
 */

import type {
  Intent,
  QueryIntent,
  GoalIntent,
  BudgetIntent,
} from '../../contracts/intent.ts'
import type { ExecuteInput, ExecuteOutput } from './_helpers/types.ts'
import { todayISO, addMonths, currentMonthYYYYMMDD, validateDateSoft, resolveQueryWindow } from './_helpers/dates.ts'
import { insertAuditTransaction } from './_helpers/audit.ts'
import { fetchAllRows } from '../../../_shared/fetchAllRows.ts'
import { spendDateOrFilter, spendDateOf, groupSpendRows } from '../../../_shared/spendDate.ts'
import { resolveCategoryToOrgSlug } from './_helpers/categoryResolution.ts'
import {
  stripAccents,
  norm,
  CATEGORY_SYNONYMS,
  levenshtein,
  findCategoryCandidates,
  type FuzzyCandidate,
} from './_helpers/fuzzy.ts'

import { recordLastEntry } from '../../../_shared/whatsappInterceptor.ts'
import { createWhatsappReviewSession } from '../../../_shared/whatsappReview.ts'

import { resolveCardDueDate } from '../../../_shared/cardDueDate.ts'
import { getOrgCategories } from '../../../_shared/categories.ts'
import { normalizeToOrgSlug } from '../../../_shared/categoryNormalization.ts'
import { extractKeyword } from '../../../_shared/extractKeyword.ts'
import { lookupClassificationRule } from '../../../_shared/classificationLookup.ts'
import { clearActiveProvocation } from '../../../_shared/whatsapp/provocations.ts'
import { findClosestCategory, AUTO_APPLY_THRESHOLD, SUGGEST_THRESHOLD, type OrgCategoryLite } from '../../../_shared/categoryFuzzyMatch.ts'
import { getOrgCards, findCardInText } from '../../../_shared/whatsapp/orgCards.ts'
import { buildFinancialPortrait, saveDeclaredMonthlyIncome } from '../../../_shared/financialPortrait.ts'
import { rankTopCategories, rankTopSubcategories } from '../../../_shared/whatsapp/topCategoriesRanker.ts'

export const FRONT_ID = 'interaction' as const

export const INTERACTION_INTENT_TYPES = [
  'query',
  'goal',
  'budget',
  'smalltalk',
  'clarification',
  'resolve_clarification',
] as const
export type InteractionIntentType = typeof INTERACTION_INTENT_TYPES[number]

export function isInteractionIntent(intent: Intent): boolean {
  return (INTERACTION_INTENT_TYPES as readonly string[]).includes(intent.type)
}

/** Dispatcher da frente Interaction. */
export async function executeInteraction(input: ExecuteInput, intent: Intent): Promise<ExecuteOutput> {
  switch (intent.type) {
    case 'query':  return await executeQuery(input, intent as QueryIntent)
    case 'goal':   return await executeGoal(input, intent as GoalIntent)
    case 'budget': return await executeBudget(input, intent as BudgetIntent)
    case 'smalltalk':
    case 'clarification':
      return { ok: false, kind: 'unsupported', error: 'no_db_action_needed' }
    case 'resolve_clarification':
      return { ok: false, kind: 'unsupported', error: 'resolve_clarification_requires_orchestrator' }
    default:
      return { ok: false, kind: 'unsupported', error: 'not_an_interaction_intent' }
  }
}

async function executeQuery(input: ExecuteInput, intent: QueryIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id } = input
  const monthStart = todayISO().slice(0, 7) + '-01'
  // Upper bound exclusivo do mês corrente. Evita somar parcelas materializadas
  // de meses/anos futuros (séries 24x/48x criam contas_pagar até 2050+).
  // Fix Elcio 23/06/2026: sem isso `balance`/`expenses_month` retornavam
  // R$ 403k incluindo 858 parcelas até 2051-02. Ver category_breakdown que
  // já faz certo.
  const monthEndExclusive = (() => {
    const [y, m] = monthStart.slice(0, 7).split('-').map(Number)
    const nm = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
    return `${nm}-01`
  })()

  // Carga 3.1 — telemetria de entrada. Permite distinguir "case não matchou"
  // (intent.topic veio diferente do esperado) de "case rodou mas falhou".
  console.info('[v3_query_topic_received]', JSON.stringify({
    topic: intent.topic,
    intent_keys: Object.keys(intent as any),
    has_action: typeof (intent as any).action === 'string',
    filters_keys: intent.filters ? Object.keys(intent.filters) : [],
  }))

  // Move I.12 estendido (20/10/2026, Nilton): "detalhe as entradas 1 por 1"
  // vinha com `detailed=true` em `income_month` e saía só o total, quatro
  // vezes. Detalhe pedido em consulta de mês é a MESMA leitura do ramo
  // `recent_entries` com o recorte do mês e o tipo — que já entrega retrato
  // no chat e a lista completa pelo link de relatório. Sem caminho novo.
  const monthTopicsTipo: Record<string, string | null> = {
    income_month: 'receita', expenses_month: 'despesa', month_summary: null, cashflow: null,
  }
  const filtersAny = (intent.filters || {}) as Record<string, unknown>
  if (filtersAny.detailed === true && intent.topic in monthTopicsTipo && !filtersAny.focus_category && !Array.isArray(filtersAny.focuses)) {
    const tipo = monthTopicsTipo[intent.topic as string]
    const month = /^\d{4}-\d{2}$/.test(String(filtersAny.month ?? ''))
      ? String(filtersAny.month)
      : todayISO().slice(0, 7)
    return executeInteraction(input, {
      ...(intent as any),
      topic: 'recent_entries',
      filters: { period: 'month', month, detailed: true, ...(tipo ? { tipo } : {}) },
    } as Intent)
  }

  switch (intent.topic) {
    case 'balance': {
      // Saldo do mês corrente — separamos REALIZADO (pago/recebido) de
      // PENDENTE (a pagar / a receber) pra evitar a UX "registrei mas saldo
      // mostra R$0" (caso Igor 01/06: registrou R$23 pendente, pediu saldo
      // imediatamente e via R$0). O render anexa as linhas de pendentes
      // quando >0, deixando explícito o que ainda não foi conciliado.
      const [
        { data: receitas },
        { data: despesas },
        { data: receitasPend },
        { data: despesasPend },
      ] = await Promise.all([
        supabase
          .from('contas_receber')
          .select('valor')
          .eq('organization_id', organization_id)
          .eq('status', 'recebido')
          .gte('data_recebimento', monthStart)
          .lt('data_recebimento', monthEndExclusive),
        supabase
          .from('contas_pagar')
          .select('valor')
          .eq('organization_id', organization_id)
          .eq('status', 'pago')
          .gte('data_pagamento', monthStart)
          .lt('data_pagamento', monthEndExclusive),
        supabase
          .from('contas_receber')
          .select('valor')
          .eq('organization_id', organization_id)
          .eq('status', 'pendente')
          .gte('data_vencimento', monthStart)
          .lt('data_vencimento', monthEndExclusive),
        supabase
          .from('contas_pagar')
          .select('valor, data_vencimento')
          .eq('organization_id', organization_id)
          .eq('status', 'pendente')
          .gte('data_vencimento', monthStart)
          .lt('data_vencimento', monthEndExclusive),
      ])

      const totalReceitas = (receitas ?? []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      const totalDespesas = (despesas ?? []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      const totalReceitasPend = (receitasPend ?? []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      const totalDespesasPend = (despesasPend ?? []).reduce((s: number, r: any) => s + Number(r.valor), 0)
      // UX-saldo: contagem de despesas pendentes nos próximos 7 dias pra
      // escolher o CTA contextual no renderer ("Quer ver os próximos
      // vencimentos?"). Reusa o array já carregado — sem nova query.
      const now7 = new Date()
      now7.setDate(now7.getDate() + 7)
      const cutoff7 = now7.toISOString().slice(0, 10)
      const today = new Date().toISOString().slice(0, 10)
      const next7Count = (despesasPend ?? []).filter((r: any) => {
        const d = String(r.data_vencimento ?? '').slice(0, 10)
        return d >= today && d <= cutoff7
      }).length
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'balance',
          receitas: totalReceitas,
          despesas: totalDespesas,
          saldo: totalReceitas - totalDespesas,
          receitas_pendentes: totalReceitasPend,
          despesas_pendentes: totalDespesasPend,
          despesas_pendentes_proximos_7d: next7Count,
          // "Quanto sobra depois de pagar tudo que vence?" — a pergunta mais
          // comum do mês tinha que virar papo por falta desse número.
          saldo_projetado: Number(
            (totalReceitas - totalDespesas - totalDespesasPend).toFixed(2),
          ),
        },
      }
    }


    case 'expenses_month': {
      const winE = resolveQueryWindow(intent.filters as Record<string, unknown>)
      const { data, error: expError } = await fetchAllRows<any>(() => supabase
        .from('contas_pagar')
        .select('id, descricao, valor, categoria, status')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .gte('data_vencimento', winE.start)
        .lt('data_vencimento', winE.endExclusive)
        .order('id', { ascending: true }))
      if (expError) throw new Error(`query_failed:expenses_month:${expError.message}`)
      const rows = data ?? []
      const total = rows.reduce((s: number, r: any) => s + Number(r.valor), 0)
      const byCategory: Record<string, number> = {}
      for (const r of rows) {
        const k = r.categoria || 'Outros'
        byCategory[k] = (byCategory[k] ?? 0) + Number(r.valor)
      }
      const items = winE.period !== 'month' && rows.length <= 8
        ? rows
            .slice()
            .sort((a: any, b: any) => Number(b.valor || 0) - Number(a.valor || 0))
            .map((r: any) => ({
              description: String(r.descricao || 'Sem descrição').trim(),
              amount: Number(r.valor || 0),
              category: String(r.categoria || 'Outros'),
            }))
        : []
      const empty = rows.length === 0
      return { ok: true, kind: 'query_result', data: { topic: 'expenses_month', total, count: rows.length, items, byCategory, empty, month: winE.month, period: winE.period, period_label: winE.label } }
    }

    case 'upcoming_bills': {
      // "Quanto ainda tenho pra pagar em agosto?" é pergunta de MÊS. Sem esse
      // filtro a lista atravessava pro mês seguinte e nunca trazia o total —
      // respondia outra pergunta (auditoria 11/08/2026).
      const filtersU = (intent.filters || {}) as Record<string, unknown>
      const monthU = String(filtersU.month ?? '').match(/^\d{4}-\d{2}$/)
        ? String(filtersU.month)
        : null

      let query = supabase
        .from('contas_pagar')
        .select('descricao, valor, data_vencimento')
        .eq('organization_id', organization_id)
        .eq('status', 'pendente')
        .order('data_vencimento', { ascending: true })

      if (monthU) {
        const [yU, mU] = monthU.split('-').map(Number)
        const nextU = mU === 12 ? `${yU + 1}-01-01` : `${yU}-${String(mU + 1).padStart(2, '0')}-01`
        query = query.gte('data_vencimento', `${monthU}-01`).lt('data_vencimento', nextU)
      } else {
        query = query.gte('data_vencimento', todayISO())
      }

      const { data } = await query.limit(60)
      const rows = data ?? []
      const total = rows.reduce((s: number, r: any) => s + Number(r.valor ?? 0), 0)
      const maxItems = monthU ? 8 : 5
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'upcoming_bills',
          month: monthU,
          items: rows.slice(0, maxItems),
          count: rows.length,
          total,
          today: todayISO(),
        },
      }
    }

    // ─── income_month (Carga 3 — Caso 1: "quanto tenho a receber em maio") ─
    // Filtro de mês: intent.filters.month (YYYY-MM) ou current.
    // Retorna recebido + a_receber separados, com lista resumida dos próximos.
    case 'income_month': {
      const filtersI = (intent.filters || {}) as Record<string, unknown>
      const winI = resolveQueryWindow(filtersI)
      const month = winI.month
      const start = winI.start
      const nextMonth = winI.endExclusive
      const { data, error: incError } = await fetchAllRows<any>(() => supabase
        .from('contas_receber')
        .select('id, descricao, valor, data_recebimento, data_vencimento, status, categoria, subcategoria')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .or(`and(data_recebimento.not.is.null,data_recebimento.gte.${start},data_recebimento.lt.${nextMonth}),and(data_recebimento.is.null,data_vencimento.gte.${start},data_vencimento.lt.${nextMonth})`)
        .order('id', { ascending: true }))
      if (incError) throw new Error(`query_failed:income_month:${incError.message}`)
      const focusFromArray = Array.isArray(filtersI.focuses) && filtersI.focuses.length > 0
        ? (filtersI.focuses[0] as { category?: string; subcategory?: string | null })
        : null
      const focusCatI = filtersI.focus_category
        ? String(filtersI.focus_category)
        : (focusFromArray?.category ? String(focusFromArray.category) : null)
      const focusSubI = filtersI.focus_subcategory
        ? String(filtersI.focus_subcategory)
        : (focusFromArray?.subcategory ? String(focusFromArray.subcategory) : null)
      const allRows = (data ?? []) as Array<{
        id: string; descricao: string; valor: number
        data_recebimento: string | null; data_vencimento: string
        status: string; categoria: string | null; subcategoria: string | null
      }>
      const rows = (focusCatI
        ? allRows.filter((r) =>
          norm(String(r.categoria ?? '')) === norm(focusCatI) &&
          (!focusSubI || norm(String(r.subcategoria ?? '')) === norm(focusSubI))
        )
        : allRows
      ).sort((a, b) => String(a.data_recebimento ?? a.data_vencimento ?? '').localeCompare(String(b.data_recebimento ?? b.data_vencimento ?? '')))
      const recebido = rows.filter((r) => r.status === 'recebido').reduce((s, r) => s + Number(r.valor || 0), 0)
      const a_receber = rows.filter((r) => r.status !== 'recebido').reduce((s, r) => s + Number(r.valor || 0), 0)
      const proximos = rows
        .filter((r) => r.status !== 'recebido')
        .slice(0, 5)
        .map((r) => ({ descricao: r.descricao, valor: Number(r.valor || 0), data_recebimento: r.data_recebimento ?? r.data_vencimento }))
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'income_month', month, items_count: rows.length, has_focus: Boolean(focusCatI),
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'income_month',
          month,
          period: winI.period,
          period_label: winI.label,
          focus_category: focusCatI,
          focus_subcategory: focusSubI,
          ...(focusCatI ? {
            items: rows.slice(0, 10).map((r) => ({
              descricao: r.descricao,
              valor: Number(r.valor || 0),
              date: r.data_recebimento ?? r.data_vencimento,
              status: r.status,
            })),
          } : {}),
          recebido,
          a_receber,
          total: recebido + a_receber,
          items_count: rows.length,
          proximos,
          empty: rows.length === 0,
        },
      }
    }

    // ─── card_invoice (consulta de fatura: total da próxima fatura por cartão) ──
    case 'card_invoice': {
      const filtersC = (intent.filters || {}) as Record<string, unknown>
      const cardHint = String(filtersC.card ?? filtersC.cartao ?? '').toLowerCase().trim()
      const month = String(filtersC.month ?? '').match(/^\d{4}-\d{2}$/)
        ? String(filtersC.month)
        : todayISO().slice(0, 7)
      // `billing_month` é texto 'AAAA-MM': comparar com 'AAAA-MM-01' deixava a
      // fatura sempre vazia ('2026-12' < '2026-12-01'). Igualdade no mesmo
      // formato + todas as páginas + compras de fatura ainda sem cartão.
      const { data, error: cardInvoiceError } = await fetchAllRows(() => supabase
        .from('contas_pagar')
        .select('id, valor, billing_month, status, credit_card_id, invoice_unlinked, credit_cards(name)')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .eq('billing_month', month)
        .or('credit_card_id.not.is.null,invoice_unlinked.eq.true')
        .order('id'))
      // I.26: consulta recusada pelo banco NUNCA vira "zero" — é falha visível.
      if (cardInvoiceError) throw new Error(`query_failed:card_invoice:${cardInvoiceError.message}`)
      const rows = (data ?? []) as Array<{ valor: number; credit_card_id: string | null; credit_cards: { name?: string } | null }>
      const byCard: Record<string, number> = {}
      for (const r of rows) {
        const k = r.credit_card_id ? (r.credit_cards?.name || 'Cartão') : 'Fatura sem cartão vinculado'
        byCard[k] = Math.round(((byCard[k] ?? 0) + Number(r.valor || 0)) * 100) / 100
      }
      let filtered = byCard
      if (cardHint) {
        const matches = Object.keys(byCard).filter((k) => norm(k).includes(norm(cardHint)))
        if (matches.length > 0) {
          filtered = Object.fromEntries(matches.map((k) => [k, byCard[k]]))
        }
      }
      const total = Object.values(filtered).reduce((s, v) => s + v, 0)
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'card_invoice', month, cards_count: Object.keys(filtered).length,
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'card_invoice',
          month,
          total,
          byCard: filtered,
          empty: Object.keys(filtered).length === 0,
          card_filter: cardHint || null,
        },
      }
    }

    // ─── category_breakdown (top categorias, ou o recorte pedido) ────────
    // I.58: janela = resolveQueryWindow (mesma dos outros tópicos), data do
    // gasto = compra no cartão / vencimento fora dele (_shared/spendDate.ts),
    // leitura paginada (fetchAllRows) e parcelado conta uma compra.
    case 'category_breakdown': {
      const filtersB = (intent.filters || {}) as Record<string, unknown>
      const win = resolveQueryWindow(filtersB)
      const month = win.month
      const readWindow = async (start: string, endExclusive: string) => {
        const res = await fetchAllRows<any>(() => supabase
          .from('contas_pagar')
          .select('id, valor, categoria, subcategoria, descricao, data_vencimento, data_compra, credit_card_id, recurrence_group_id, total_parcelas, credit_cards(name)')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .or(spendDateOrFilter(start, endExclusive))
          .order('id', { ascending: true }))
        if (res.error) throw new Error(`query_failed:category_breakdown:${res.error.message}`)
        return groupSpendRows(res.data)
      }
      const data = await readWindow(win.start, win.endExclusive)
      const toItems = (rows: any[]) => rows
        .slice()
        .sort((x, y) => spendDateOf(y).localeCompare(spendDateOf(x)))
        .map((r) => ({
          description: r.descricao || 'sem descrição',
          amount: Number(r.purchase_total || 0),
          installments: Number(r.installments || 1),
          date: spendDateOf(r) || null,
          card: r.credit_cards?.name ?? null,
        }))
      const sumOf = (rows: any[]) => rows.reduce((s, r) => s + Number(r.purchase_total || 0), 0)
      const lastInclusiveDay = (endEx: string) => {
        const d = new Date(`${endEx.slice(0, 10)}T12:00:00Z`)
        if (Number.isNaN(d.getTime())) return endEx.slice(0, 10)
        d.setUTCDate(d.getUTCDate() - 1)
        return d.toISOString().slice(0, 10)
      }
      const matchesFocus = (f: { category?: string; subcategory?: string | null }) => (r: any) =>
        norm(String(r.categoria ?? '')) === norm(String(f.category)) &&
        (!f.subcategory || norm(String(r.subcategoria ?? '')) === norm(String(f.subcategory)))
      const windowMeta = { period: win.period, period_label: win.label }

      // Um ou vários recortes: MESMA forma (lista de recortes). Identidade do
      // catálogo veio da IA; o código só soma.
      const multi = Array.isArray(filtersB.focuses)
        ? (filtersB.focuses as Array<{ category?: string; subcategory?: string | null }>).filter((f) => f?.category)
        : []
      const single = filtersB.focus_category
        ? [{ category: String(filtersB.focus_category), subcategory: filtersB.focus_subcategory ? String(filtersB.focus_subcategory) : null }]
        : []
      const rawWanted = multi.length > 0 ? multi : single
      if (rawWanted.length > 0) {
        // Consolidação limpa: quando a IA devolve 2+ subcategorias da MESMA
        // categoria-mãe (ex.: Restaurante + Lanche em "almoço"), ou a categoria
        // inteira junto de uma subcategoria dela, consolidamos na categoria-mãe
        // preservando a ordem da primeira ocorrência.
        const byCat = new Map<string, Array<{ category: string; subcategory: string | null }>>()
        for (const f of rawWanted) {
          const cat = String(f.category)
          const key = norm(cat)
          const list = byCat.get(key) ?? []
          list.push({ category: cat, subcategory: f.subcategory ? String(f.subcategory) : null })
          byCat.set(key, list)
        }
        const wanted: Array<{ category: string; subcategory: string | null }> = []
        const seenCat = new Set<string>()
        for (const f of rawWanted) {
          const cat = String(f.category)
          const key = norm(cat)
          if (seenCat.has(key)) continue
          seenCat.add(key)
          const group = byCat.get(key) ?? []
          const hasParent = group.some((g) => !g.subcategory)
          const distinctSubs = new Set(group.map((g) => norm(g.subcategory ?? '')).filter(Boolean))
          if (hasParent || distinctSubs.size >= 2) {
            wanted.push({ category: cat, subcategory: null })
          } else {
            wanted.push(group[0])
          }
        }

        const buildSubBreakdown = (rows: any[]) => {
          const subMap = new Map<string, { subcategory: string | null; total: number; count: number }>()
          for (const r of rows) {
            const rawSub = String(r.subcategoria ?? '').trim()
            const key = norm(rawSub) || '__geral__'
            const cur = subMap.get(key) ?? { subcategory: rawSub || null, total: 0, count: 0 }
            cur.total += Number(r.purchase_total || 0)
            cur.count += 1
            subMap.set(key, cur)
          }
          return [...subMap.values()].sort((a, b) => b.total - a.total)
        }

        const focuses = wanted.map((f) => {
          const rows = data.filter(matchesFocus(f))
          const items = toItems(rows)
          const by_subcategory = !f.subcategory ? buildSubBreakdown(rows) : []
          const top_items = items
            .slice()
            .sort((a, b) => b.amount - a.amount)
            .slice(0, 3)

          // Nota factual honesta: se pediu subcategoria específica e ela veio
          // zerada, mas a categoria-mãe tem gastos no período, devolvemos o
          // resumo real da categoria-mãe sem atribuir à subcategoria vazia.
          let parent_summary: {
            category: string
            total: number
            entries: number
            by_subcategory: Array<{ subcategory: string | null; total: number; count: number }>
          } | null = null
          if (f.subcategory && rows.length === 0) {
            const parentRows = data.filter((r: any) => norm(String(r.categoria ?? '')) === norm(f.category))
            if (parentRows.length > 0) {
              parent_summary = {
                category: f.category,
                total: sumOf(parentRows),
                entries: parentRows.length,
                by_subcategory: buildSubBreakdown(parentRows).slice(0, 3),
              }
            }
          }

          return {
            focus_category: String(f.category),
            focus_subcategory: f.subcategory ? String(f.subcategory) : null,
            total: sumOf(rows),
            entries: rows.length,
            items,
            by_subcategory,
            top_items,
            ...(parent_summary ? { parent_summary } : {}),
          }
        })
        const monthTotal = sumOf(data)
        // Comparação com o mês anterior só quando a janela é um mês e um recorte.
        let previousTotal: number | null = null
        if (win.period === 'month' && focuses.length === 1) {
          const [y, m] = month.split('-').map(Number)
          const pm = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
          const prev = await readWindow(`${pm}-01`, win.start)
          previousTotal = sumOf(prev.filter(matchesFocus(wanted[0])))
        }

        // Move I.74 + I.77: reaproveita o Magic Link seguro (`mode: 'report'`, Move I.12)
        // para categoria/subcategoria única (> 8 ou detalhado) E para múltiplos focos (> 5 ou detalhado).
        let magic_link_url: string | null = null
        let magic_link_expires_at: string | null = null
        const nonEmptyFocuses = focuses.filter((f) => f.entries > 0)
        const totalFocusEntries = nonEmptyFocuses.reduce((s, f) => s + f.entries, 0)
        const totalFocusExpenses = nonEmptyFocuses.reduce((s, f) => s + f.total, 0)
        const primaryFocus = focuses.length === 1 ? focuses[0] : null
        const wantsCategoryReport = focuses.length === 1
          ? !!primaryFocus && (primaryFocus.entries > 8 || (filtersB.detailed === true && primaryFocus.entries > 0))
          : (totalFocusEntries > 5 || (filtersB.detailed === true && totalFocusEntries > 0))
        const reportPhone = String((input as any).phone ?? '').trim()
        if (wantsCategoryReport && nonEmptyFocuses.length > 0 && reportPhone && (input as any).user_id) {
          try {
            const nowIso = new Date().toISOString()
            const reportFocuses = nonEmptyFocuses.map((f) => ({
              category: f.focus_category,
              subcategory: f.focus_subcategory,
            }))
            const targetKeyFocusPart = reportFocuses
              .map((f) => `${norm(f.category)}:${norm(f.subcategory ?? '')}`)
              .sort()
              .join('|')
            const session = await createWhatsappReviewSession({
              supabase,
              organizationId: organization_id,
              userId: String((input as any).user_id),
              phone: reportPhone,
              source: 'report',
              targetKey: `report:cat:${win.period}:${win.start}:${win.endExclusive}:${targetKeyFocusPart}`,
              draft: {
                draft_id: `report_cat_${Date.now()}`,
                source: 'text',
                status: 'draft',
                mode: 'report',
                created_at: nowIso,
                updated_at: nowIso,
                assumptions: { installment_value_mode: 'total' },
                review_reason: 'report',
                report: {
                  period: win.period,
                  from: win.start,
                  to: lastInclusiveDay(win.endExclusive),
                  to_exclusive: win.endExclusive,
                  tipo: 'despesa',
                  total_count: totalFocusEntries,
                  total_expenses: totalFocusExpenses,
                  total_incomes: 0,
                  balance: -totalFocusExpenses,
                  focus_category: focuses.length === 1 && primaryFocus ? primaryFocus.focus_category : null,
                  focus_subcategory: focuses.length === 1 && primaryFocus ? primaryFocus.focus_subcategory : null,
                  focuses: reportFocuses,
                  focus_label: null,
                  date_basis: 'spend',
                },
                items: [],
                summary: {
                  count: totalFocusEntries,
                  expense_count: totalFocusEntries,
                  income_count: 0,
                  total_expense_amount: totalFocusExpenses,
                  total_income_amount: 0,
                },
              },
            })
            magic_link_url = session.url
            magic_link_expires_at = session.expiresAt ?? null
          } catch (err) {
            console.warn('[v3_category_report_link_failed]', String((err as Error)?.message || err))
          }
        }

        console.info('[v3_query_topic_handled]', JSON.stringify({
          topic: 'category_breakdown', month, period: win.period, focuses: focuses.length,
          entries: totalFocusEntries,
          magic_link: !!magic_link_url,
        }))
        return {
          ok: true,
          kind: 'query_result',
          data: {
            topic: 'category_breakdown',
            month,
            ...windowMeta,
            focuses,
            total: monthTotal,
            total_focus_entries: totalFocusEntries,
            pct: win.period === 'month' && focuses.length === 1 && monthTotal > 0
              ? Math.round((focuses[0].total / monthTotal) * 100)
              : null,
            previous_total: previousTotal,
            detailed: filtersB.detailed === true,
            magic_link_url,
            magic_link_expires_at,
            empty: focuses.every((f) => f.entries === 0),
          },
        }
      }

      const byCategory: Record<string, number> = {}
      for (const r of data) {
        const k = r.categoria || 'Outros'
        byCategory[k] = (byCategory[k] ?? 0) + Number(r.purchase_total || 0)
      }
      const total = Object.values(byCategory).reduce((s, v) => s + v, 0)
      const top = Object.entries(byCategory)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([cat, val]) => ({ category: cat, total: val, pct: total > 0 ? Math.round((val / total) * 100) : 0 }))
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'category_breakdown', month, period: win.period, top_count: top.length,
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: { topic: 'category_breakdown', month, ...windowMeta, total, top, empty: top.length === 0 },
      }
    }

    case 'budget': {
      const monthYear = todayISO().slice(0, 7)
      const targetCategoryRaw = String(intent.filters?.category ?? intent.filters?.focus_category ?? '').toLowerCase().trim() || undefined

      const { data: budgets } = await supabase
        .from('budgets')
        .select('category, monthly_limit, subcategoria')
        .eq('organization_id', organization_id)
        .eq('month_year', monthYear)

      if (!budgets || budgets.length === 0) {
        return { ok: true, kind: 'query_result', data: { topic: 'budget', empty: true, target: targetCategoryRaw } }
      }

      const availableNames: string[] = budgets.map((b: any) => b.category)

      let filtered = budgets
      let didYouMeanCandidates: string[] | null = null

      if (targetCategoryRaw) {
        let direct = budgets.filter((b: any) => {
          const bc = norm(b.category)
          const tc = norm(targetCategoryRaw)
          return bc === tc || bc.includes(tc) || tc.includes(bc)
        })

        if (direct.length === 0) {
          const candidates = findCategoryCandidates(targetCategoryRaw, availableNames)
          const high = candidates.filter(c => c.score >= 80)
          if (high.length === 1) {
            direct = budgets.filter((b: any) => b.category === high[0].category)
          } else if (candidates.length >= 1) {
            didYouMeanCandidates = candidates.slice(0, 3).map(c => c.category)
          }
        }

        filtered = direct

        if (filtered.length === 0) {
          return {
            ok: true,
            kind: 'query_result',
            data: {
              topic: 'budget',
              not_found: true,
              target: targetCategoryRaw,
              available: availableNames,
              suggestions: didYouMeanCandidates,
            },
          }
        }
      }

      const monthStartLocal = monthYear + '-01'
      const { data: expenses } = await supabase
        .from('contas_pagar')
        .select('valor, categoria, subcategoria')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .gte('data_vencimento', monthStartLocal)

      const items = filtered.map((b: any) => {
        const bcat = norm(b.category)
        const bsub = b.subcategoria ? norm(b.subcategoria) : null
        const spent = (expenses ?? []).reduce((sum: number, e: any) => {
          const ec = norm(e.categoria || '')
          if (ec !== bcat) return sum
          if (bsub) {
            const es = e.subcategoria ? norm(e.subcategoria) : ''
            if (es !== bsub) return sum
          }
          return sum + Number(e.valor || 0)
        }, 0)
        const limit = Number(b.monthly_limit || 0)
        const pct = limit > 0 ? Math.round((spent / limit) * 100) : 0
        const status = pct >= 100 ? 'estourado' : pct >= 80 ? 'atencao' : 'ok'
        return {
          category: b.category,
          subcategory: b.subcategoria,
          limit,
          spent,
          remaining: Math.max(0, limit - spent),
          pct,
          status,
        }
      })

      return { ok: true, kind: 'query_result', data: { topic: 'budget', items } }
    }

    // ─── subcategories_list ────────────────────────────────────────────────
    // Pergunta NLP-first: "quais subcategorias tem em moradia?",
    // "altera categoria e subcategoria, mas não sei quais opções tem".
    //
    // Estratégia:
    //   1. Tenta `intent.filters.category` (a IA preenche quando o usuário cita).
    //   2. Se ausente, infere do `last_entry.snapshot.categoria` (lançamento ativo).
    //   3. Carrega subcategorias reais via `getOrgCategories` (mesma fonte da UI).
    //   4. Faz fuzzy match na categoria pedida → resolve subcategorias daquela categoria.
    //   5. Devolve `{ topic: 'subcategories_list', category, subcategories[] }`.
    //   6. Quando o usuário misturou edição+dúvida, o pipeline-v2 vai persistir
    //      pending_clarification com awaiting_field='last_entry_subcategory' usando
    //      o `pending_clarification_hint` do data — assim o próximo turno do
    //      usuário ("aluguel") já é interpretado como escolha de subcategoria.
    case 'subcategories_list': {
      const filters = (intent.filters || {}) as Record<string, unknown>
      const requestedCategoryRaw = String(filters.category ?? filters.focus_category ?? '').trim()

      // Carrega contexto do org (mesma chamada usada em todos handlers que precisam
      // de categorias dinâmicas — evita hardcoded list).
      let payload
      try {
        payload = await getOrgCategories(supabase, organization_id)
      } catch (e) {
        return {
          ok: false,
          kind: 'error',
          error: `subcategories_list_load_failed: ${(e as Error).message}`,
        }
      }

      // Se a IA não citou categoria, tenta inferir do last_entry (lançamento ativo).
      let inferredFromActiveEntry: string | null = null
      let activeEntrySnapshot: any = null
      if (!requestedCategoryRaw && (input as any).phone) {
        try {
          const { data: state } = await supabase
            .from('whatsapp_conversation_state')
            .select('last_entry_snapshot, expires_at')
            .eq('phone', (input as any).phone)
            .maybeSingle()
          if (
            state?.last_entry_snapshot?.categoria &&
            new Date(state.expires_at).getTime() > Date.now()
          ) {
            inferredFromActiveEntry = String(state.last_entry_snapshot.categoria).trim()
            activeEntrySnapshot = state.last_entry_snapshot
          }
        } catch (_e) {
          // best-effort — sem snapshot não bloqueia
        }
      }

      const targetCategoryRaw = requestedCategoryRaw || inferredFromActiveEntry || ''

      // Sem categoria de jeito nenhum → devolve catálogo de categorias pra usuário escolher.
      // Render mostra lista numerada e fecha com "Qual delas?".
      if (!targetCategoryRaw) {
        const allCategories = [
          ...payload.expenseCategories.map((c) => ({ nome: c.nome, slug: c.slug })),
          ...payload.incomeCategories
            .filter((c) => !payload.expenseCategories.find((e) => e.slug === c.slug))
            .map((c) => ({ nome: c.nome, slug: c.slug })),
        ]
        return {
          ok: true,
          kind: 'query_result',
          data: {
            topic: 'subcategories_list',
            category: null,
            subcategories: [],
            available_categories: allCategories.map((c) => c.nome),
            ask_category_first: true,
            from_active_entry: false,
          },
        }
      }

      // Match na categoria — combina exato/contains (rápido) e cai pra fuzzy se nada bater.
      const allCats = [...payload.expenseCategories, ...payload.incomeCategories]
      const normCat = targetCategoryRaw.toLowerCase().trim()
      let matched = allCats.find(
        (c) =>
          c.slug.toLowerCase() === normCat ||
          c.nome.toLowerCase() === normCat ||
          c.slug.toLowerCase().includes(normCat) ||
          c.nome.toLowerCase().includes(normCat),
      )

      // Fuzzy fallback (helper já existente em categoryFuzzyMatch.ts)
      if (!matched) {
        try {
          const lite: OrgCategoryLite[] = allCats.map((c) => ({ slug: c.slug, nome: c.nome }))
          const fuzzy = findClosestCategory(targetCategoryRaw, lite)
          if (fuzzy && fuzzy.via !== 'none' && fuzzy.score >= AUTO_APPLY_THRESHOLD) {
            matched = allCats.find((c) => c.slug === fuzzy.matched_slug)
          } else if (fuzzy && fuzzy.via !== 'none' && fuzzy.score >= SUGGEST_THRESHOLD) {
            // Threshold de sugestão — Render mostra "você quis dizer X?"
            return {
              ok: true,
              kind: 'query_result',
              data: {
                topic: 'subcategories_list',
                category: null,
                subcategories: [],
                target: targetCategoryRaw,
                not_found: true,
                suggestions: [fuzzy.matched_name],
                from_active_entry: !!inferredFromActiveEntry,
              },
            }
          }
        } catch (_e) {
          // se o helper fuzzy falhar, segue como not_found (sem suggestions)
        }
      }

      if (!matched) {
        return {
          ok: true,
          kind: 'query_result',
          data: {
            topic: 'subcategories_list',
            category: null,
            subcategories: [],
            target: targetCategoryRaw,
            not_found: true,
            suggestions: [],
            available_categories: allCats.slice(0, 12).map((c) => c.nome),
            from_active_entry: !!inferredFromActiveEntry,
          },
        }
      }

      // Fix 20: ranqueia Top 5 subcategorias por uso (90d) + boost contextual.
      // Quando há mais que 5, sinaliza needs_magic_link_for_pick=true pro
      // pipeline-v2 gerar magic link reusando whatsapp_review_sessions.
      const rankedSubs = await rankTopSubcategories({
        supabase,
        organizationId: organization_id,
        parentCategorySlug: matched.slug,
        tipo: matched.tipo === 'receber' ? 'receber' : 'pagar',
        limit: 5,
        contextDescription: activeEntrySnapshot?.descricao ?? null,
        contextSupplier: activeEntrySnapshot?.fornecedor ?? activeEntrySnapshot?.card_name ?? null,
      })

      const subs = rankedSubs.top.map((s) => s.nome)

      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'subcategories_list',
          category: matched.nome,
          category_slug: matched.slug,
          subcategories: subs,
          subcategories_total: rankedSubs.total,
          has_more: rankedSubs.hasMore,
          // Pipeline-v2 cria magic link quando hasMore E há active entry.
          needs_magic_link_for_pick: rankedSubs.hasMore,
          from_active_entry: !!inferredFromActiveEntry,
          // Se veio do last_entry ativo, o pipeline-v2 deve persistir pending_clarification
          // (awaiting_field='last_entry_subcategory') pra próxima resposta do usuário ser
          // interpretada como escolha de subcategoria — fechando edição+dúvida em 2 turnos.
          pending_clarification_hint: inferredFromActiveEntry
            ? {
                awaiting_field: 'last_entry_subcategory',
                question_asked: `Qual subcategoria de *${matched.nome}* combina?`,
                field_hint: subs.join(' | ') || 'qualquer subcategoria desta categoria',
                context_label: 'edição do último lançamento',
                pending_transaction: activeEntrySnapshot,
              }
            : null,
        },
      }
    }

    // ─── Fix 19/20: categories_list ───────────────────────────────────────
    // "quais categorias eu tenho cadastradas?", "me lista todas as categorias",
    // "quero trocar a categoria do último, quais que tem?".
    //
    // Fix 20: devolve Top 5 ranqueadas por uso (90d) + boost contextual via
    // descrição/fornecedor da última transação. NUNCA despeja catálogo
    // inteiro no chat — quando total > 5, o pipeline-v2 oferece magic link.
    case 'categories_list': {
      const filters = (intent.filters || {}) as Record<string, unknown>
      const tipoFilter = String(filters.tipo ?? '').toLowerCase().trim()
      // Contexto opcional pra boost: descrição/fornecedor da última transação ativa.
      const contextDescription = (filters.context_description as string | null) ?? null
      const contextSupplier = (filters.context_supplier as string | null) ?? null

      // Determina tipo: se filtro explícito ou inferido como receita
      const askIncome = tipoFilter === 'receita'
      const askExpense = tipoFilter === 'despesa' || !tipoFilter

      const [expenseRes, incomeRes] = await Promise.all([
        askExpense
          ? rankTopCategories({
              supabase,
              organizationId: organization_id,
              tipo: 'pagar',
              limit: 5,
              contextDescription,
              contextSupplier,
            })
          : Promise.resolve({ top: [], total: 0, hasMore: false }),
        askIncome || !tipoFilter
          ? rankTopCategories({
              supabase,
              organizationId: organization_id,
              tipo: 'receber',
              limit: 5,
              contextDescription,
              contextSupplier,
            })
          : Promise.resolve({ top: [], total: 0, hasMore: false }),
      ])

      const totalCatalog = expenseRes.total + incomeRes.total
      const hasMore = expenseRes.hasMore || incomeRes.hasMore || totalCatalog > 5

      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'categories_list',
          // Top 5 cada (despesa/receita) com nome + reason pra explicar ranking
          expense_top: expenseRes.top.map((c) => ({ nome: c.nome, slug: c.slug, hits: c.hits_90d, reason: c.reason })),
          income_top: incomeRes.top.map((c) => ({ nome: c.nome, slug: c.slug, hits: c.hits_90d, reason: c.reason })),
          expense_total: expenseRes.total,
          income_total: incomeRes.total,
          total: totalCatalog,
          has_more: hasMore,
          tipo_filter: tipoFilter || null,
          // Pipeline-v2 vai criar magic link quando has_more=true E houver active entry.
          // Sinal pra ele: "preciso de pick visual" — pipeline decide entry-id/contexto.
          needs_magic_link_for_pick: hasMore,
        },
      }
    }

    // ─── Fix 19: cards_list ───────────────────────────────────────────────
    // "quais cartões tenho cadastrados?", "me lista os cartões".
    // Devolve nome + final + limite + uso atual estimado (mês corrente).
    case 'cards_list': {
      // I.26: colunas reais de credit_cards (o select antigo pedia nomes em
      // português que nunca existiram e a lista sempre voltava vazia).
      const { data: cards, error: cardsError } = await supabase
        .from('credit_cards')
        .select('id, nome:name, ultimos_digitos:last_four_digits, limite:credit_limit, fechamento:closing_day, vencimento:due_day, ativo:is_active')
        .eq('organization_id', organization_id)
        .eq('is_active', true)
        .is('deleted_at', null)
        .order('name', { ascending: true })
      if (cardsError) throw new Error(`query_failed:cards_list:${cardsError.message}`)

      const cardsList = cards ?? []
      const monthYear = todayISO().slice(0, 7)
      const monthStartLocal = monthYear + '-01'
      const items = await Promise.all(
        cardsList.map(async (c: any) => {
          const { data: usage } = await supabase
            .from('contas_pagar')
            .select('valor')
            .eq('organization_id', organization_id)
            .eq('credit_card_id', c.id)
            .neq('status', 'cancelado')
            .gte('data_vencimento', monthStartLocal)
          const used = (usage ?? []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
          const limit = Number(c.limite || 0)
          const pct = limit > 0 ? Math.round((used / limit) * 100) : 0
          return {
            id: c.id,
            nome: c.nome,
            final: c.ultimos_digitos ?? null,
            limite: limit,
            usado: used,
            disponivel: Math.max(0, limit - used),
            pct,
            fechamento: c.fechamento ?? null,
            vencimento: c.vencimento ?? null,
          }
        }),
      )
      return {
        ok: true,
        kind: 'query_result',
        data: { topic: 'cards_list', cards: items, empty: items.length === 0 },
      }
    }

    // ─── Fix 19: recent_entries ───────────────────────────────────────────
    // "lista os últimos lançamentos", "o que registrei hoje", "últimas despesas".
    //
    // 18/08/2026 (trace 1bd0fc94): "todos os lançamentos desde que comecei"
    // caía aqui e virava "os 10 últimos" em silêncio, porque o contrato só
    // conhecia `day`/`month`. Agora o recorte vem da própria fala
    // (`period: range|all` + `from`/`to`) e a leitura devolve o PERÍODO
    // INTEIRO — contagem e totais dos dois lados — com uma amostra dos mais
    // recentes. Nada de tópico novo: é a mesma consulta com alcance de verdade.
    case 'recent_entries': {
      const filters = (intent.filters || {}) as Record<string, unknown>
      const tipoFilter = String(filters.tipo ?? '').toLowerCase().trim()
      const sampleSize = Math.min(Number(filters.limit ?? 10), 20)
      const period = String(filters.period ?? '').toLowerCase().trim()
      const isoDate = (v: unknown) =>
        /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null
      const monthFilter = /^\d{4}-\d{2}$/.test(String(filters.month ?? ''))
        ? String(filters.month)
        : null

      // Janela pedida na fala. Sem janela, segue o comportamento de sempre.
      let from: string | null = isoDate(filters.from)
      let to: string | null = isoDate(filters.to)
      if (period === 'day') {
        from = from ?? todayISO()
        to = to ?? todayISO()
      } else if (monthFilter || period === 'month') {
        const m = monthFilter ?? todayISO().slice(0, 7)
        from = from ?? `${m}-01`
        // Último dia do mês: primeiro dia do mês seguinte menos um dia.
        const nextMonthStart = addMonths(`${m}-01`, 1)
        const lastDay = new Date(new Date(`${nextMonthStart}T12:00:00Z`).getTime() - 86400000)
          .toISOString().slice(0, 10)
        to = to ?? lastDay
      }
      const scoped = period === 'all' || !!from || !!to

      const withScope = (q: any) => {
        let out = q
        if (from) out = out.gte('data_vencimento', from)
        if (to) out = out.lte('data_vencimento', to)
        return out
      }

      const cols = 'id, descricao, valor, categoria, subcategoria, data_vencimento, status, created_at'
      // Numa janela, o que importa é a competência (vencimento); em "últimos
      // lançamentos", é a ordem de chegada.
      const orderCol = scoped ? 'data_vencimento' : 'created_at'
      // Amostra pra conversa; o total do período vem das linhas completas.
      const fetchLimit = scoped ? 1000 : sampleSize

      const [pagarRes, receberRes] = await Promise.all([
        tipoFilter === 'receita'
          ? Promise.resolve({ data: [] as any[] })
          : withScope(
              supabase
                .from('contas_pagar')
                .select(cols)
                .eq('organization_id', organization_id)
                .neq('status', 'cancelado'),
            )
              .order(orderCol, { ascending: false })
              .limit(fetchLimit),
        tipoFilter === 'despesa'
          ? Promise.resolve({ data: [] as any[] })
          : withScope(
              supabase
                .from('contas_receber')
                .select(cols)
                .eq('organization_id', organization_id)
                .neq('status', 'cancelado'),
            )
              .order(orderCol, { ascending: false })
              .limit(fetchLimit),
      ])

      const all = [
        ...((pagarRes.data ?? []) as any[]).map((r: any) => ({ ...r, type: 'expense' as const, table: 'contas_pagar' as const })),
        ...((receberRes.data ?? []) as any[]).map((r: any) => ({ ...r, type: 'income' as const, table: 'contas_receber' as const })),
      ].sort((a, b) => {
        const ka = String(scoped ? (a.data_vencimento ?? a.created_at) : a.created_at)
        const kb = String(scoped ? (b.data_vencimento ?? b.created_at) : b.created_at)
        return kb.localeCompare(ka)
      })

      const merged = all.slice(0, sampleSize)

      const sum = (rows: any[]) => rows.reduce((acc, r) => acc + Number(r.valor || 0), 0)
      const despesas = all.filter((r) => r.type === 'expense')
      const receitas = all.filter((r) => r.type === 'income')
      const dates = all
        .map((r) => String(r.data_vencimento ?? '').slice(0, 10))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort()

      // PR-3e Fix 1 — Emite `listed_entries` (idx 1-based + id + table) pro
      // orchestrator persistir via recordLastTopic. Assim "cancela o 1 e o 3"
      // do turno seguinte vira cancel_scope='by_indices' resolvível.
      const listed_entries = merged.map((r: any, i: number) => ({
        idx: i + 1,
        id: r.id,
        table: r.table,
      }))

      // Move I.12 — Consulta grande vira relatório: o WhatsApp resume, o link
      // mostra. Nada de despejar 40 linhas no chat; a leitura é a mesma
      // (uma passada, uma ferramenta), só a entrega muda de tamanho.
      let magic_link_url: string | null = null
      let magic_link_expires_at: string | null = null
      // Detalhe pedido é lista entregue: com `detailed`, o link sai mesmo
      // que o período caiba na amostra.
      const wantsReport = scoped && (all.length > merged.length || (filters.detailed === true && all.length > 0))
      const reportPhone = String((input as any).phone ?? '').trim()
      if (wantsReport && reportPhone && (input as any).user_id) {
        try {
          const nowIso = new Date().toISOString()
          const session = await createWhatsappReviewSession({
            supabase,
            organizationId: organization_id,
            userId: String((input as any).user_id),
            phone: reportPhone,
            source: 'report',
            targetKey: `report:${period || 'range'}:${from ?? ''}:${to ?? ''}:${tipoFilter || 'todos'}`,
            draft: {
              draft_id: `report_${Date.now()}`,
              source: 'text',
              status: 'draft',
              mode: 'report',
              created_at: nowIso,
              updated_at: nowIso,
              assumptions: { installment_value_mode: 'total' },
              review_reason: 'report',
              report: {
                period: (period === 'all' || period === 'range' || period === 'month' || period === 'day')
                  ? period
                  : (from || to ? 'range' : null),
                from: from ?? (dates[0] ?? null),
                to: to ?? (dates[dates.length - 1] ?? null),
                tipo: tipoFilter === 'despesa' || tipoFilter === 'receita' ? tipoFilter : null,
                total_count: all.length,
                total_expenses: sum(despesas),
                total_incomes: sum(receitas),
                balance: sum(receitas) - sum(despesas),
              },
              items: [],
              summary: {
                count: all.length,
                expense_count: despesas.length,
                income_count: receitas.length,
                total_expense_amount: sum(despesas),
                total_income_amount: sum(receitas),
              },
            },
          })
          magic_link_url = session.url
          magic_link_expires_at = session.expiresAt ?? null
        } catch (err) {
          // Link é conforto, não condição: falhou, a conversa segue com a amostra.
          console.warn('[v3_report_link_failed]', String((err as Error)?.message || err))
        }
      }

      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'recent_entries',
          items: merged,
          listed_entries,
          empty: merged.length === 0,
          tipo_filter: tipoFilter || null,
          // Alcance: o que a pessoa perguntou, respondido no tamanho certo.
          period: period || null,
          period_from: from ?? (dates[0] ?? null),
          period_to: to ?? (dates[dates.length - 1] ?? null),
          total_count: all.length,
          total_expenses: sum(despesas),
          total_incomes: sum(receitas),
          balance: sum(receitas) - sum(despesas),
          magic_link_url,
          magic_link_expires_at,
          // Ids do período pra montar o link de conferência sem reler o banco.
          period_entries: all.slice(0, 60).map((r: any) => ({
            id: r.id,
            table: r.table,
            type: r.type,
            descricao: r.descricao,
            valor: Number(r.valor || 0),
            categoria: r.categoria ?? null,
            subcategoria: r.subcategoria ?? null,
            data_vencimento: r.data_vencimento ?? null,
          })),
        },
      }
    }


    case 'help': {
      // Fix 56.11 — `query.topic='help'` é a pergunta canônica "o que vc faz?".
      // Antes caía em `unsupported` e o pipeline degradava pro menu legado
      // "Quase peguei… consultar ou registrar". Agora devolvemos a ajuda real.
      return {
        ok: true,
        kind: 'query_result',
        data: { topic: 'help', filters: intent.filters ?? {} },
      }
    }

    // ─── cashflow (fluxo de caixa do mês) ────────────────────────────────
    // Entradas (recebidas + a receber) vs saídas (pagas + a pagar), com
    // saldo atual (realizado) e saldo projetado (com tudo liquidado).
    case 'cashflow': {
      const filtersCF = (intent.filters || {}) as Record<string, unknown>
      const winCF = resolveQueryWindow(filtersCF)
      const month = winCF.month
      const start = winCF.start
      const nextMonth = winCF.endExclusive
      const [recRes, payRes] = await Promise.all([
        supabase
          .from('contas_receber')
          .select('descricao, valor, data_recebimento, status')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .gte('data_recebimento', start)
          .lt('data_recebimento', nextMonth)
          .order('data_recebimento', { ascending: true }),
        supabase
          .from('contas_pagar')
          .select('descricao, valor, data_vencimento, status')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .gte('data_vencimento', start)
          .lt('data_vencimento', nextMonth)
          .order('data_vencimento', { ascending: true }),
      ])
      const rec = (recRes.data ?? []) as Array<{ descricao: string; valor: number; data_recebimento: string; status: string }>
      const pay = (payRes.data ?? []) as Array<{ descricao: string; valor: number; data_vencimento: string; status: string }>
      const recebidas = rec.filter((r) => r.status === 'recebido').reduce((s, r) => s + Number(r.valor || 0), 0)
      const aReceber = rec.filter((r) => r.status !== 'recebido').reduce((s, r) => s + Number(r.valor || 0), 0)
      const pagas = pay.filter((p) => p.status === 'pago').reduce((s, p) => s + Number(p.valor || 0), 0)
      const aPagar = pay.filter((p) => p.status !== 'pago').reduce((s, p) => s + Number(p.valor || 0), 0)
      const saldoAtual = recebidas - pagas
      const saldoProjetado = (recebidas + aReceber) - (pagas + aPagar)
      const proximos = pay
        .filter((p) => p.status !== 'pago')
        .slice(0, 5)
        .map((p) => ({ descricao: p.descricao, valor: Number(p.valor || 0), data_vencimento: p.data_vencimento }))
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'cashflow', month, rec_count: rec.length, pay_count: pay.length,
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'cashflow',
          month,
          period: winCF.period,
          period_label: winCF.label,
          recebidas,
          a_receber: aReceber,
          pagas,
          a_pagar: aPagar,
          saldo_atual: saldoAtual,
          saldo_projetado: saldoProjetado,
          proximos_vencimentos: proximos,
          empty: rec.length === 0 && pay.length === 0,
        },
      }
    }

    // ─── month_summary (resumo consolidado do mês) ───────────────────────
    // Receita + despesa + saldo + top 3 categorias + total em faturas.
    case 'month_summary': {
      const filtersMS = (intent.filters || {}) as Record<string, unknown>
      // Move I.11b: dia, intervalo ou mês — o recorte vem do plano (trace
      // 5a2112d7: range 25/10 virou o mês inteiro).
      const winMS = resolveQueryWindow(filtersMS)
      // Move I.71: se chegar foco por chamada direta, delega para category_breakdown.
      if (filtersMS.focus_category || (Array.isArray(filtersMS.focuses) && filtersMS.focuses.length > 0)) {
        return executeInteraction(input, { ...(intent as any), topic: 'category_breakdown' } as Intent)
      }
      const month = winMS.month
      const isDay = winMS.period === 'day'
      const detailed = filtersMS.detailed === true
      const start = winMS.start
      const nextMonth = winMS.endExclusive
      const [recRes, payRes, invRes] = await Promise.all([
        supabase
          .from('contas_receber')
          .select('valor, status, descricao, categoria')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .gte('data_recebimento', start)
          .lt('data_recebimento', nextMonth),
        supabase
          .from('contas_pagar')
          .select('valor, categoria, subcategoria, descricao, status')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .gte('data_vencimento', start)
          .lt('data_vencimento', nextMonth),
        // Fatura do mês: `billing_month` é texto 'AAAA-MM' (comparar com
        // 'AAAA-MM-01' zerava esta parte do resumo para todo mundo).
        fetchAllRows(() => supabase
          .from('contas_pagar')
          .select('id, valor, credit_card_id')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .eq('billing_month', month)
          .or('credit_card_id.not.is.null,invoice_unlinked.eq.true')
          .order('id')),
      ])
      const rec = (recRes.data ?? []) as Array<{ valor: number; status: string; descricao?: string; categoria?: string }>
      const pay = (payRes.data ?? []) as Array<{ valor: number; categoria: string; subcategoria?: string; descricao?: string; status: string }>
      // I.26: consulta recusada pelo banco NUNCA vira "zero" — é falha visível.
      for (const r of [recRes, payRes, invRes]) {
        if (r.error) throw new Error(`query_failed:month_summary:${r.error.message}`)
      }
      const inv = (invRes.data ?? []) as Array<{ valor: number }>
      const receitas = rec.reduce((s, r) => s + Number(r.valor || 0), 0)
      const despesas = pay.reduce((s, p) => s + Number(p.valor || 0), 0)
      const faturasTotal = inv.reduce((s, i) => s + Number(i.valor || 0), 0)
      const byCat: Record<string, number> = {}
      for (const p of pay) {
        const k = p.categoria || 'Outros'
        byCat[k] = (byCat[k] ?? 0) + Number(p.valor || 0)
      }
      const topCategorias = Object.entries(byCat)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([cat, val]) => ({
          category: cat,
          total: val,
          pct: despesas > 0 ? Math.round((val / despesas) * 100) : 0,
        }))
      const detalhes = detailed
        ? [
          ...pay.map((p) => ({
            direction: 'expense' as const,
            description: p.descricao || 'sem descrição',
            amount: Number(p.valor || 0),
            category: p.categoria || 'Outros',
            subcategory: p.subcategoria || null,
          })),
          ...rec.map((r) => ({
            direction: 'income' as const,
            description: r.descricao || 'sem descrição',
            amount: Number(r.valor || 0),
            category: r.categoria || 'Outros',
            subcategory: null,
          })),
        ].sort((a, b) => b.amount - a.amount)
        : []
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'month_summary', month, period: winMS.period, from: start, to_exclusive: nextMonth,
        detailed, rec_count: rec.length, pay_count: pay.length,
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'month_summary',
          month,
          period: winMS.period,
          period_label: winMS.label,
          day: isDay ? start : null,
          detailed,
          detalhes,
          receitas,
          despesas,
          saldo: receitas - despesas,
          top_categorias: topCategorias,
          faturas_total: faturasTotal,
          empty: rec.length === 0 && pay.length === 0,
        },
      }
    }

    // ─── entries_review (feedback sobre o que o usuário registrou) ───────
    // Não é lista (recent_entries) nem planilha (month_summary): é leitura
    // avaliativa. Só devolve FATO calculado — as observações do render nascem
    // desses números, nunca de elogio genérico. Zero chamada extra de IA.
    case 'entries_review': {
      const monthER = todayISO().slice(0, 7)
      const startER = `${monthER}-01`
      const nextER = (() => {
        const [y, m] = monthER.split('-').map(Number)
        const nm = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
        return `${nm}-01`
      })()
      // Mês magro cai para os últimos 30 dias: feedback com 1 lançamento não
      // é feedback. O recorte usado vai no payload e aparece na resposta.
      const d30 = (() => {
        const d = new Date(`${todayISO()}T12:00:00`)
        d.setDate(d.getDate() - 30)
        return d.toISOString().slice(0, 10)
      })()

      const loadER = async (from: string, to: string) => {
        const [payRes, recRes] = await Promise.all([
          supabase
            .from('contas_pagar')
            .select('valor, categoria, subcategoria, descricao, status, data_vencimento, credit_card_id')
            .eq('organization_id', organization_id)
            .neq('status', 'cancelado')
            .gte('data_vencimento', from)
            .lt('data_vencimento', to),
          supabase
            .from('contas_receber')
            .select('valor, categoria, descricao, status, data_recebimento')
            .eq('organization_id', organization_id)
            .neq('status', 'cancelado')
            .gte('data_recebimento', from)
            .lt('data_recebimento', to),
        ])
        // I.26: consulta recusada pelo banco NUNCA vira "zero" — é falha visível.
        if (payRes.error) throw new Error(`query_failed:entries_review:${payRes.error.message}`)
        if (recRes.error) throw new Error(`query_failed:entries_review:${recRes.error.message}`)
        return {
          pay: (payRes.data ?? []) as Array<Record<string, any>>,
          rec: (recRes.data ?? []) as Array<Record<string, any>>,
        }
      }

      let range: 'month' | 'last_30d' = 'month'
      let { pay, rec } = await loadER(startER, nextER)
      if (pay.length + rec.length < 3) {
        const wider = await loadER(d30, todayISO())
        if (wider.pay.length + wider.rec.length > pay.length + rec.length) {
          pay = wider.pay
          rec = wider.rec
          range = 'last_30d'
        }
      }

      const despesasER = pay.reduce((s, p) => s + Number(p.valor || 0), 0)
      const receitasER = rec.reduce((s, r) => s + Number(r.valor || 0), 0)

      const byCatER: Record<string, number> = {}
      for (const p of pay) {
        const k = String(p.categoria || 'Outros')
        byCatER[k] = (byCatER[k] ?? 0) + Number(p.valor || 0)
      }
      const topER = Object.entries(byCatER)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([category, total]) => ({
          category,
          total,
          pct: despesasER > 0 ? Math.round((total / despesasER) * 100) : 0,
        }))

      const isGeneric = (value: unknown) => {
        const v = String(value ?? '').trim().toLowerCase()
        return !v || v === 'outros' || v === 'geral' || v === 'sem categoria'
      }
      const semCategoria = pay.filter((p) => isGeneric(p.categoria) || isGeneric(p.subcategoria)).length
      const pendentes = [...pay, ...rec].filter((e) => String(e.status || '') === 'pendente').length
      const diasComLancamento = new Set(
        [...pay.map((p) => p.data_vencimento), ...rec.map((r) => r.data_recebimento)]
          .filter(Boolean)
          .map((d) => String(d).slice(0, 10)),
      ).size
      const maior = pay.reduce<{ description: string; amount: number } | null>((acc, p) => {
        const amount = Number(p.valor || 0)
        if (!acc || amount > acc.amount) {
          return { description: String(p.descricao || 'sem descrição'), amount }
        }
        return acc
      }, null)

      // Orçamento só entra quando existe e quando o gasto da categoria já
      // pressiona o teto. Observação sem dado por trás não é emitida.
      const { data: budgetRows } = await supabase
        .from('budgets')
        .select('category, monthly_limit')
        .eq('organization_id', organization_id)
        .eq('month_year', monthER)
      const budgetAlerts = ((budgetRows ?? []) as Array<{ category: string; monthly_limit: number }>)
        .map((b) => {
          const limit = Number(b.monthly_limit || 0)
          const spent = byCatER[b.category] ?? 0
          return { category: b.category, limit, spent, pct: limit > 0 ? Math.round((spent / limit) * 100) : 0 }
        })
        .filter((b) => b.limit > 0 && b.pct >= 80)
        .sort((a, b) => b.pct - a.pct)
        .slice(0, 2)

      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'entries_review', month: monthER, range,
        pay_count: pay.length, rec_count: rec.length,
        sem_categoria: semCategoria, budget_alerts: budgetAlerts.length,
      }))

      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'entries_review',
          month: monthER,
          range,
          total_lancamentos: pay.length + rec.length,
          despesas: despesasER,
          receitas: receitasER,
          saldo: receitasER - despesasER,
          top_categorias: topER,
          sem_categoria: semCategoria,
          pendentes,
          dias_com_lancamento: diasComLancamento,
          maior_gasto: maior,
          budget_alerts: budgetAlerts,
          empty: pay.length + rec.length === 0,
        },
      }
    }

    // ─── goals (sonhos ativos com progresso) ─────────────────────────────
    // O tópico já era declarado em `queryTopics.ts` e prometido à IA em
    // `axia-capabilities.ts`, mas não tinha execução: caía no `default` e o
    // usuário recebia "não gravei nada" (trace eda78445, 22/08/2026).
    case 'goals': {
      const { data, error } = await supabase
        .from('goals')
        .select('id, title, current_amount, target_amount, deadline, category, is_completed')
        .eq('organization_id', organization_id)
        .eq('is_completed', false)
        .order('priority', { ascending: true })
        .order('deadline', { ascending: true, nullsFirst: false })
        .limit(5)
      if (error) return { ok: false, kind: 'error', error: error.message }
      const goals = (data ?? []) as Array<Record<string, any>>
      console.info('[v3_query_topic_handled]', JSON.stringify({ topic: 'goals', count: goals.length }))
      return {
        ok: true,
        kind: 'query_result',
        data: { topic: 'goals', goals, empty: goals.length === 0 },
      }
    }

    // ─── investments (carteira resumida) ─────────────────────────────────
    // Carteira vazia é RESULTADO VAZIO, nunca erro: quem não tem posição
    // merece a resposta "você ainda não tem", não uma falha técnica.
    case 'investments': {
      const { data, error } = await supabase
        .from('investments')
        .select('name, ticker, type, initial_value, current_value')
        .eq('organization_id', organization_id)
        .eq('is_active', true)
        .order('current_value', { ascending: false })
        .limit(50)
      if (error) return { ok: false, kind: 'error', error: error.message }
      const positions = (data ?? []) as Array<Record<string, any>>
      const invested = positions.reduce((s, i) => s + Number(i.initial_value ?? 0), 0)
      const current = positions.reduce((s, i) => s + Number(i.current_value ?? 0), 0)
      const byType: Record<string, { count: number; current: number; invested: number }> = {}
      for (const inv of positions) {
        const key = String(inv.type ?? 'outros')
        byType[key] ??= { count: 0, current: 0, invested: 0 }
        byType[key].count++
        byType[key].current += Number(inv.current_value ?? 0)
        byType[key].invested += Number(inv.initial_value ?? 0)
      }
      console.info('[v3_query_topic_handled]', JSON.stringify({ topic: 'investments', count: positions.length }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'investments',
          total_positions: positions.length,
          total_invested: invested,
          total_current: current,
          total_profit: current - invested,
          profit_pct: invested > 0 ? Math.round(((current - invested) / invested) * 10000) / 100 : 0,
          by_type: Object.entries(byType).map(([type, v]) => ({ type, ...v })),
          top_positions: positions.slice(0, 5).map((i) => ({
            name: i.name,
            ticker: i.ticker,
            type: i.type,
            current_value: Number(i.current_value ?? 0),
            profit: Number(i.current_value ?? 0) - Number(i.initial_value ?? 0),
          })),
          empty: positions.length === 0,
        },
      }
    }


    // ─── Move I.45 — savings_insight (economia por níveis reais) ─────────
    case 'savings_insight': {
      const declaredIncome = Number((intent.filters as any)?.declared_monthly_income ?? 0)
      let incomeJustSaved: number | null = null
      if (Number.isFinite(declaredIncome) && declaredIncome > 0 && input.phone) {
        await saveDeclaredMonthlyIncome(supabase, organization_id, input.phone, declaredIncome)
        incomeJustSaved = declaredIncome
      }
      const monthSI = typeof (intent.filters as any)?.month === 'string' && /^\d{4}-\d{2}$/.test((intent.filters as any).month)
        ? String((intent.filters as any).month)
        : undefined
      const portrait = await buildFinancialPortrait(supabase, organization_id, {
        phone: input.phone ?? null,
        month: monthSI,
      })
      console.info('[v3_query_topic_handled]', JSON.stringify({
        topic: 'savings_insight',
        month: portrait.month,
        level: portrait.level,
        expense_total: portrait.expenses.total_month,
        income_source: portrait.income.source,
        income_just_saved: incomeJustSaved,
      }))
      return {
        ok: true,
        kind: 'query_result',
        data: {
          topic: 'savings_insight',
          portrait,
          income_just_saved: incomeJustSaved,
          empty: portrait.level === 0,
        },
      }
    }

    default:
      console.warn('[v3_query_topic_unsupported]', JSON.stringify({
        topic: intent.topic,
        intent_keys: Object.keys(intent as any),
      }))
      return { ok: false, kind: 'unsupported', error: `query_topic_${intent.topic}_not_implemented` }
  }
}

// ─── Step 8.4 — Goals (Sonhos) via WhatsApp ────────────────────────────────
// ─── Step 8.4 — Goals (Sonhos) via WhatsApp ──────────────────────────────────
// Mapa de ícones/cores por categoria (espelha defaults do client useGoals).
const GOAL_CATEGORY_ICONS: Record<string, { icon: string; color: string }> = {
  savings: { icon: 'PiggyBank', color: 'hsl(195 100% 45%)' },
  debt: { icon: 'TrendingDown', color: 'hsl(0 85% 60%)' },
  investment: { icon: 'TrendingUp', color: 'hsl(140 70% 45%)' },
  purchase: { icon: 'ShoppingBag', color: 'hsl(280 75% 55%)' },
  emergency: { icon: 'ShieldAlert', color: 'hsl(15 90% 55%)' },
  travel: { icon: 'Plane', color: 'hsl(200 90% 50%)' },
  education: { icon: 'GraduationCap', color: 'hsl(45 95% 55%)' },
  health: { icon: 'Heart', color: 'hsl(340 80% 55%)' },
  other: { icon: 'Target', color: 'hsl(220 15% 50%)' },
}

/**
 * Procura metas do org cujo title bate (fuzzy) com o hint do usuário.
 * Usa pg_trgm via similarity() — índice idx_goals_title_trgm criado na migration.
 * Threshold 0.3 = match permissivo (boa cobertura, baixa rejeição falsa).
 * Retorna até 3 candidatas ordenadas por similaridade DESC.
 */
async function findGoalsByFuzzyTitle(
  supabase: any,
  organization_id: string,
  hint: string,
  options: { onlyActive?: boolean; limit?: number } = {},
): Promise<Array<{ id: string; title: string; current_amount: number; target_amount: number; is_completed: boolean; similarity: number }>> {
  const limit = options.limit ?? 3
  const onlyActive = options.onlyActive ?? true
  try {
    // Tenta RPC com similarity (rápido, usa índice GIN trgm).
    const { data, error } = await supabase.rpc('match_goals_by_title', {
      p_org_id: organization_id,
      p_hint: hint,
      p_limit: limit,
      p_only_active: onlyActive,
    })
    if (!error && Array.isArray(data)) {
      return data.map((g: any) => ({
        id: g.id,
        title: g.title,
        current_amount: Number(g.current_amount ?? 0),
        target_amount: Number(g.target_amount ?? 0),
        is_completed: !!g.is_completed,
        similarity: Number(g.similarity ?? 0),
      }))
    }
  } catch (_e) { /* RPC pode não existir ainda — fallback abaixo */ }

  // Fallback: ILIKE simples (sem ranking) caso RPC não exista.
  const cleanHint = hint.replace(/[%_]/g, '').trim()
  if (!cleanHint) return []
  let q = supabase
    .from('goals')
    .select('id, title, current_amount, target_amount, is_completed')
    .eq('organization_id', organization_id)
    .ilike('title', `%${cleanHint}%`)
    .limit(limit)
  if (onlyActive) q = q.eq('is_completed', false)
  const { data: rows } = await q
  return (rows || []).map((g: any) => ({
    id: g.id,
    title: g.title,
    current_amount: Number(g.current_amount ?? 0),
    target_amount: Number(g.target_amount ?? 0),
    is_completed: !!g.is_completed,
    similarity: 0.5, // placeholder — sem ranking
  }))
}

async function executeGoal(input: ExecuteInput, intent: GoalIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id, phone } = input

  // ─── LIST: top 5 metas ativas com progresso ─────────────────────────────
  if (intent.action === 'list') {
    const { data, error } = await supabase
      .from('goals')
      .select('id, title, current_amount, target_amount, deadline, category, is_completed')
      .eq('organization_id', organization_id)
      .eq('is_completed', false)
      .order('priority', { ascending: true })
      .order('deadline', { ascending: true, nullsFirst: false })
      .limit(5)
    if (error) return { ok: false, kind: 'error', error: error.message }
    return {
      ok: true,
      kind: 'goal_list',
      data: { goals: data || [] },
    }
  }

  // ─── CREATE: nova meta (+ 1º aporte se initial_amount) ──────────────────
  if (intent.action === 'create') {
    const title = (intent.title || '').trim()
    const target = Number(intent.target_amount || 0)
    if (!title || target <= 0) {
      return {
        ok: false,
        kind: 'unsupported',
        error: 'goal_create_missing_fields',
        data: { action: 'goal_create', need: !title ? 'title' : 'target_amount' },
      }
    }
    const category = intent.category || 'savings'
    const visual = GOAL_CATEGORY_ICONS[category] || GOAL_CATEGORY_ICONS.other
    const initial = Math.max(0, Number(intent.initial_amount || 0))
    let deadline: string | null = null
    if (intent.deadline_months && intent.deadline_months > 0) {
      const d = new Date()
      d.setMonth(d.getMonth() + intent.deadline_months)
      deadline = d.toISOString().slice(0, 10)
    }
    const isCompleted = initial >= target
    const insertRow: Record<string, unknown> = {
      user_id,
      organization_id,
      title,
      target_amount: target,
      current_amount: initial,
      category,
      icon: visual.icon,
      color: visual.color,
      priority: 5,
      deadline,
      is_completed: isCompleted,
      completed_at: isCompleted ? new Date().toISOString() : null,
    }
    const { data: newGoal, error } = await supabase
      .from('goals')
      .insert(insertRow)
      .select('id, title, current_amount, target_amount, deadline, category, is_completed')
      .single()
    if (error) return { ok: false, kind: 'error', error: error.message }

    // Registra aporte inicial em goal_contributions pra histórico fiel.
    if (initial > 0) {
      try {
        await supabase.from('goal_contributions').insert({
          goal_id: newGoal.id,
          user_id,
          organization_id,
          amount: initial,
          type: 'deposit',
          notes: 'Valor inicial via WhatsApp',
          date: todayISO(),
        })
      } catch (e) {
        console.warn('[executeGoal] initial contribution insert failed:', (e as Error).message)
      }
    }

    // Limpa active_provocation — provocação resolveu (criou meta).
    if (phone) { try { await clearActiveProvocation(supabase, phone) } catch (_e) {} }

    const monthlySuggestion = intent.deadline_months && intent.deadline_months > 0
      ? +(target / intent.deadline_months).toFixed(2)
      : null
    return {
      ok: true,
      kind: 'goal_created',
      data: {
        id: newGoal.id,
        title: newGoal.title,
        target_amount: Number(newGoal.target_amount),
        current_amount: Number(newGoal.current_amount),
        deadline: newGoal.deadline,
        category: newGoal.category,
        is_completed: newGoal.is_completed,
        monthly_suggestion: monthlySuggestion,
        deadline_months: intent.deadline_months ?? null,
        initial_amount: initial,
      },
    }
  }

  // ─── ADD_CONTRIBUTION: aporte em meta existente (com fuzzy match) ───────
  if (intent.action === 'add_contribution') {
    const amount = Number(intent.monthly_amount || intent.initial_amount || 0)
    if (amount <= 0) {
      return { ok: false, kind: 'unsupported', error: 'goal_contribution_no_amount', data: { action: 'goal_add_contribution' } }
    }
    const hint = (intent.reference_goal || intent.title || '').trim()
    if (!hint) {
      // Sem hint → lista metas ativas pra usuário escolher.
      const { data: actives } = await supabase
        .from('goals')
        .select('id, title, current_amount, target_amount')
        .eq('organization_id', organization_id)
        .eq('is_completed', false)
        .order('priority', { ascending: true })
        .limit(5)
      return {
        ok: true,
        kind: 'goal_disambiguation',
        data: { reason: 'no_hint', amount, candidates: actives || [] },
      }
    }
    const candidates = await findGoalsByFuzzyTitle(supabase, organization_id, hint, { onlyActive: true })
    if (candidates.length === 0) {
      return {
        ok: true,
        kind: 'goal_disambiguation',
        data: { reason: 'no_match', amount, hint, candidates: [] },
      }
    }
    if (candidates.length > 1 && (candidates[0].similarity - candidates[1].similarity) < 0.15) {
      // Empate técnico — pede pro usuário escolher
      return {
        ok: true,
        kind: 'goal_disambiguation',
        data: { reason: 'ambiguous', amount, hint, candidates },
      }
    }
    const target = candidates[0]
    const newAmount = Math.max(0, Number(target.current_amount) + amount)
    const completed = newAmount >= Number(target.target_amount)
    const { data: updated, error } = await supabase
      .from('goals')
      .update({
        current_amount: newAmount,
        is_completed: completed,
        completed_at: completed ? new Date().toISOString() : null,
      })
      .eq('id', target.id)
      .eq('organization_id', organization_id)
      .select('id, title, current_amount, target_amount, is_completed')
      .single()
    if (error) return { ok: false, kind: 'error', error: error.message }

    try {
      await supabase.from('goal_contributions').insert({
        goal_id: target.id,
        user_id,
        organization_id,
        amount,
        type: 'deposit',
        notes: 'Aporte via WhatsApp',
        date: todayISO(),
      })
    } catch (e) {
      console.warn('[executeGoal] contribution insert failed:', (e as Error).message)
    }

    if (phone) { try { await clearActiveProvocation(supabase, phone) } catch (_e) {} }

    return {
      ok: true,
      kind: 'goal_contribution_added',
      data: {
        id: updated.id,
        title: updated.title,
        amount_added: amount,
        current_amount: Number(updated.current_amount),
        target_amount: Number(updated.target_amount),
        is_completed: updated.is_completed,
        progress_pct: Math.min(100, Math.round((Number(updated.current_amount) / Number(updated.target_amount)) * 100)),
      },
    }
  }

  // ─── UPDATE_TARGET: muda valor-alvo de uma meta ─────────────────────────
  if (intent.action === 'update_target') {
    const newTarget = Number(intent.target_amount || 0)
    const hint = (intent.reference_goal || intent.title || '').trim()
    if (newTarget <= 0 || !hint) {
      return { ok: false, kind: 'unsupported', error: 'goal_update_missing_fields', data: { action: 'goal_update_target' } }
    }
    const candidates = await findGoalsByFuzzyTitle(supabase, organization_id, hint, { onlyActive: true })
    if (candidates.length === 0) {
      return { ok: true, kind: 'goal_disambiguation', data: { reason: 'no_match', hint, candidates: [] } }
    }
    const target = candidates[0]
    const { data: updated, error } = await supabase
      .from('goals')
      .update({ target_amount: newTarget })
      .eq('id', target.id)
      .eq('organization_id', organization_id)
      .select('id, title, current_amount, target_amount')
      .single()
    if (error) return { ok: false, kind: 'error', error: error.message }
    return {
      ok: true,
      kind: 'goal_target_updated',
      data: {
        id: updated.id,
        title: updated.title,
        old_target: Number(target.target_amount),
        new_target: Number(updated.target_amount),
        current_amount: Number(updated.current_amount),
      },
    }
  }

  // ─── COMPLETE: marca como concluída ─────────────────────────────────────
  if (intent.action === 'complete') {
    const hint = (intent.reference_goal || intent.title || '').trim()
    if (!hint) {
      return { ok: false, kind: 'unsupported', error: 'goal_complete_no_hint', data: { action: 'goal_complete' } }
    }
    const candidates = await findGoalsByFuzzyTitle(supabase, organization_id, hint, { onlyActive: true })
    if (candidates.length === 0) {
      return { ok: true, kind: 'goal_disambiguation', data: { reason: 'no_match', hint, candidates: [] } }
    }
    const target = candidates[0]
    const { data: updated, error } = await supabase
      .from('goals')
      .update({
        is_completed: true,
        completed_at: new Date().toISOString(),
        current_amount: Math.max(Number(target.current_amount), Number(target.target_amount)),
      })
      .eq('id', target.id)
      .eq('organization_id', organization_id)
      .select('id, title, current_amount, target_amount')
      .single()
    if (error) return { ok: false, kind: 'error', error: error.message }
    return {
      ok: true,
      kind: 'goal_completed',
      data: {
        id: updated.id,
        title: updated.title,
        target_amount: Number(updated.target_amount),
      },
    }
  }

  return { ok: false, kind: 'unsupported', error: `goal_action_unsupported:${intent.action}` }
}

async function executeBudget(input: ExecuteInput, intent: BudgetIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id } = input
  const monthYear = currentMonthYYYYMMDD()

  // ─── LIST: top 5 orçamentos do mês ──────────────────────────────────────
  if (intent.action === 'list') {
    const { data, error } = await supabase
      .from('budgets')
      .select('id, category, subcategoria, monthly_limit, month_year, is_recurring')
      .eq('organization_id', organization_id)
      .eq('month_year', monthYear)
      .order('display_order', { ascending: true, nullsFirst: false })
      .limit(8)
    if (error) return { ok: false, kind: 'error', error: error.message }
    return { ok: true, kind: 'budget_list', data: { budgets: data || [], month_year: monthYear } }
  }

  // ─── CREATE / UPDATE: upsert por (org, category, month_year) ────────────
  if (intent.action === 'create' || intent.action === 'update') {
    const limit = Number(intent.limit_amount || 0)
    const rawCat = (intent.category || '').trim()
    if (!rawCat || limit <= 0) {
      return {
        ok: false,
        kind: 'unsupported',
        error: 'budget_create_missing_fields',
        data: { action: 'budget_create', need: !rawCat ? 'category' : 'limit_amount' },
      }
    }
    const cat = await resolveCategoryToOrgSlug(supabase, organization_id, rawCat)
    if (!cat) return { ok: false, kind: 'error', error: 'budget_category_unresolved' }

    // Tenta encontrar orçamento existente p/ esse mês.
    const { data: existing } = await supabase
      .from('budgets')
      .select('id, monthly_limit')
      .eq('organization_id', organization_id)
      .eq('category', cat.slug)
      .eq('month_year', monthYear)
      .is('subcategoria', null)
      .maybeSingle()

    if (existing?.id) {
      const oldLimit = Number(existing.monthly_limit)
      const { data: updated, error } = await supabase
        .from('budgets')
        .update({ monthly_limit: limit, is_recurring: true })
        .eq('id', existing.id)
        .select('id, category, monthly_limit, month_year')
        .single()
      if (error) return { ok: false, kind: 'error', error: error.message }
      return {
        ok: true,
        kind: 'budget_updated',
        data: {
          id: updated.id,
          category: cat.slug,
          category_display: cat.display,
          old_limit: oldLimit,
          new_limit: Number(updated.monthly_limit),
          month_year: monthYear,
        },
      }
    }

    const { data: created, error } = await supabase
      .from('budgets')
      .insert({
        user_id,
        organization_id,
        category: cat.slug,
        monthly_limit: limit,
        month_year: monthYear,
        is_recurring: true,
      })
      .select('id, category, monthly_limit, month_year')
      .single()
    if (error) return { ok: false, kind: 'error', error: error.message }
    return {
      ok: true,
      kind: 'budget_created',
      data: {
        id: created.id,
        category: cat.slug,
        category_display: cat.display,
        limit_amount: Number(created.monthly_limit),
        month_year: monthYear,
      },
    }
  }

  // ─── DELETE: remove orçamento da categoria no mês corrente ──────────────
  if (intent.action === 'delete') {
    const rawCat = (intent.category || '').trim()
    if (!rawCat) {
      return { ok: false, kind: 'unsupported', error: 'budget_delete_no_category', data: { action: 'budget_delete' } }
    }
    const cat = await resolveCategoryToOrgSlug(supabase, organization_id, rawCat)
    if (!cat) return { ok: false, kind: 'error', error: 'budget_category_unresolved' }
    const { data: existing } = await supabase
      .from('budgets')
      .select('id')
      .eq('organization_id', organization_id)
      .eq('category', cat.slug)
      .eq('month_year', monthYear)
      .maybeSingle()
    if (!existing?.id) {
      return {
        ok: true,
        kind: 'budget_deleted',
        data: { category: cat.slug, category_display: cat.display, was_present: false },
      }
    }
    const { error } = await supabase.from('budgets').delete().eq('id', existing.id)
    if (error) return { ok: false, kind: 'error', error: error.message }
    return {
      ok: true,
      kind: 'budget_deleted',
      data: { category: cat.slug, category_display: cat.display, was_present: true },
    }
  }

  return { ok: false, kind: 'unsupported', error: `budget_action_unsupported:${intent.action}` }
}
